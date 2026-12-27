import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { failureWasReported, runWithFailureTracking } from "../failures/index.js";
import { logger } from "../logger.js";
import { composeBilling } from "./index.js";
import type { CreateCheckoutSessionInput } from "./stripe-billing-client.js";
import { createStripeBillingClient } from "./stripe-client.js";

interface CheckoutSession {
  id: string;
  object: "checkout.session";
  customer: string;
  status: "open" | "expired";
  url: string;
  metadata: Record<string, string>;
  params: URLSearchParams;
}

interface SubscriptionFixture {
  id: string;
  object: "subscription";
  customer: string;
  status: string;
  cancel_at_period_end: boolean;
  metadata: Record<string, string>;
  items: {
    object: "list";
    data: {
      id: string;
      price: { id: string };
      quantity: number;
      current_period_end: number;
    }[];
  };
}

/**
 * Stripe's Checkout Sessions API as far as Hub can observe it. A create replays its first
 * response for a reused idempotency key, as Stripe does, and refuses a reused key whose
 * parameters differ.
 */
class LocalStripe {
  private readonly sessions: CheckoutSession[] = [];
  private readonly subscriptions = new Map<string, SubscriptionFixture>();
  private readonly replays = new Map<string, { body: string; session: CheckoutSession }>();
  /** Stripe failing every expire request with a server error, or recovering. */
  expireOutage = false;
  /** Stripe failing subscription retrieves with a server error. */
  subscriptionOutage = false;
  /** Runs once a create has made a new session, to stand in for a request racing this one. */
  afterCreate: (() => void) | undefined;
  private readonly server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => this.handle(request, body, response));
  });

  get checkoutSessions(): readonly CheckoutSession[] {
    return this.sessions;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("server has no port");
    return `http://127.0.0.1:${address.port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private handle(request: IncomingMessage, body: string, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://stripe.test");
    if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const key = String(request.headers["idempotency-key"]);
      const replay = this.replays.get(key);
      if (replay !== undefined && replay.body !== body) {
        return send(response, 400, { error: { type: "idempotency_error" } });
      }
      if (replay !== undefined) return send(response, 200, view(replay.session));
      const params = new URLSearchParams(body);
      const id = `cs_test_${this.sessions.length + 1}`;
      const session: CheckoutSession = {
        id,
        object: "checkout.session",
        customer: params.get("customer") ?? "",
        status: "open",
        url: `https://checkout.stripe.test/c/pay/${id}`,
        metadata: metadataOf(params),
        params,
      };
      this.sessions.push(session);
      this.replays.set(key, { body, session });
      this.afterCreate?.();
      return send(response, 200, view(session));
    }
    if (request.method === "GET" && url.pathname === "/v1/checkout/sessions") {
      const data = this.sessions
        .filter((session) => session.customer === url.searchParams.get("customer"))
        .filter((session) => session.status === url.searchParams.get("status"))
        .map(view);
      return send(response, 200, { object: "list", data, has_more: false });
    }
    const subscriptionId = /^\/v1\/subscriptions\/([^/]+)$/u.exec(url.pathname)?.[1];
    if (request.method === "GET" && subscriptionId !== undefined) {
      return this.handleGetSubscription(subscriptionId, response);
    }
    const [, id, action] =
      /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/u.exec(url.pathname) ?? [];
    const session = this.sessions.find((candidate) => candidate.id === id);
    if (session === undefined)
      return send(response, 404, { error: { type: "invalid_request_error" } });
    if (request.method === "GET" && action === undefined) return send(response, 200, view(session));
    if (this.expireOutage) return send(response, 503, { error: { type: "api_error" } });
    if (session.status !== "open") {
      // Stripe only expires an open session.
      return send(response, 400, { error: { type: "invalid_request_error" } });
    }
    this.expire(session.id);
    send(response, 200, view(session));
  }

  private handleGetSubscription(subscriptionId: string, response: ServerResponse): void {
    if (this.subscriptionOutage) return send(response, 503, { error: { type: "api_error" } });
    const subscription = this.subscriptions.get(subscriptionId);
    if (subscription === undefined) {
      return send(response, 404, { error: { type: "invalid_request_error" } });
    }
    send(response, 200, subscription);
  }

  expire(id: string): void {
    const session = this.sessions.find((candidate) => candidate.id === id);
    if (session !== undefined) session.status = "expired";
  }

  setSubscription(subscription: SubscriptionFixture): void {
    this.subscriptions.set(subscription.id, subscription);
  }
}

function metadataOf(params: URLSearchParams): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [name, value] of params) {
    const key = /^metadata\[(.+)\]$/u.exec(name)?.[1];
    if (key !== undefined) metadata[key] = value;
  }
  return metadata;
}

function view({ params: _params, ...session }: CheckoutSession) {
  return session;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

const CHECKOUT: CreateCheckoutSessionInput = {
  organizationId: "org-acme",
  customerId: "cus_acme",
  priceId: "price_team",
  quantity: 3,
  successUrl: "https://hub.test/billing?checkout=success",
  cancelUrl: "https://hub.test/billing",
};

describe("Stripe billing client", () => {
  let stripe: LocalStripe;
  let apiBaseUrl: string;

  beforeEach(async () => {
    stripe = new LocalStripe();
    apiBaseUrl = await stripe.start();
  });

  afterEach(() => stripe.stop());

  it("lets the customer enter a promotion code in Checkout", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });

    assert.deepEqual(await client.createCheckoutSession(CHECKOUT), {
      url: "https://checkout.stripe.test/c/pay/cs_test_1",
    });

    const [session] = stripe.checkoutSessions;
    assert.equal(session?.params.get("allow_promotion_codes"), "true");
    assert.equal(session?.params.get("client_reference_id"), "org-acme");
  });

  it("reuses the open Checkout link for an identical retry", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });

    const first = await client.createCheckoutSession(CHECKOUT);
    const retry = await client.createCheckoutSession(CHECKOUT);

    assert.deepEqual(retry, first);
    assert.deepEqual(
      stripe.checkoutSessions.map(({ id, status }) => ({ id, status })),
      [{ id: "cs_test_1", status: "open" }],
    );
  });

  it("returns a payable link when a checkout goes back to an earlier choice", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });

    await client.createCheckoutSession(CHECKOUT);
    await client.createCheckoutSession({ ...CHECKOUT, priceId: "price_business" });
    const back = await client.createCheckoutSession(CHECKOUT);

    assert.deepEqual(back, { url: "https://checkout.stripe.test/c/pay/cs_test_3" });
    assert.deepEqual(
      stripe.checkoutSessions.map(({ id, status }) => ({ id, status })),
      [
        { id: "cs_test_1", status: "expired" },
        { id: "cs_test_2", status: "expired" },
        { id: "cs_test_3", status: "open" },
      ],
    );
  });

  it("finishes replacing an earlier Checkout link when a retry follows a failed expiry", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });
    await client.createCheckoutSession(CHECKOUT);

    stripe.expireOutage = true;
    await assert.rejects(client.createCheckoutSession({ ...CHECKOUT, quantity: 4 }));
    stripe.expireOutage = false;
    const retry = await client.createCheckoutSession({ ...CHECKOUT, quantity: 4 });

    assert.deepEqual(retry, { url: "https://checkout.stripe.test/c/pay/cs_test_2" });
    assert.deepEqual(
      stripe.checkoutSessions.map(({ id, status }) => ({ id, status })),
      [
        { id: "cs_test_1", status: "expired" },
        { id: "cs_test_2", status: "open" },
      ],
    );
  });

  it("returns the link when a concurrent identical checkout already expired the earlier one", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });
    await client.createCheckoutSession(CHECKOUT);

    stripe.afterCreate = () => stripe.expire("cs_test_1");
    const changed = await client.createCheckoutSession({ ...CHECKOUT, quantity: 4 });

    assert.deepEqual(changed, { url: "https://checkout.stripe.test/c/pay/cs_test_2" });
  });

  it("leaves only the newest Checkout link payable when the checkout changes", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });

    await client.createCheckoutSession(CHECKOUT);
    await client.createCheckoutSession({ ...CHECKOUT, quantity: 4 });
    const plan = await client.createCheckoutSession({ ...CHECKOUT, priceId: "price_business" });

    assert.deepEqual(plan, { url: "https://checkout.stripe.test/c/pay/cs_test_3" });
    assert.deepEqual(
      stripe.checkoutSessions.map(({ id, status }) => ({ id, status })),
      [
        { id: "cs_test_1", status: "expired" },
        { id: "cs_test_2", status: "expired" },
        { id: "cs_test_3", status: "open" },
      ],
    );
  });

  it("distinguishes unmanaged, managed, unavailable, and failing subscription reads", async () => {
    const client = createStripeBillingClient("sk_test_local", { apiBaseUrl });
    stripe.setSubscription({
      id: "sub_sponsor",
      object: "subscription",
      customer: "cus_sponsor",
      status: "active",
      cancel_at_period_end: false,
      metadata: {},
      items: {
        object: "list",
        data: [
          {
            id: "si_sponsor",
            price: { id: "price_sponsor_monthly" },
            quantity: 1,
            current_period_end: 1_893_456_000,
          },
        ],
      },
    });
    stripe.setSubscription({
      id: "sub_hub",
      object: "subscription",
      customer: "cus_acme",
      status: "active",
      cancel_at_period_end: false,
      metadata: { organizationId: "org-acme" },
      items: {
        object: "list",
        data: [
          {
            id: "si_hub",
            price: { id: "price_team" },
            quantity: 3,
            current_period_end: 1_893_456_000,
          },
        ],
      },
    });
    stripe.setSubscription({
      id: "sub_hub_empty",
      object: "subscription",
      customer: "cus_acme",
      status: "incomplete",
      cancel_at_period_end: false,
      metadata: { organizationId: "org-acme" },
      items: { object: "list", data: [] },
    });

    assert.deepEqual(await client.getSubscription("sub_sponsor"), { kind: "unmanaged" });
    assert.deepEqual(await client.getSubscription("sub_hub"), {
      kind: "managed",
      subscription: {
        id: "sub_hub",
        customerId: "cus_acme",
        organizationId: "org-acme",
        priceId: "price_team",
        quantity: 3,
        status: "active",
        currentPeriodEnd: new Date(1_893_456_000 * 1000),
        cancelAtPeriodEnd: false,
      },
    });
    assert.deepEqual(await client.getSubscription("sub_hub_empty"), { kind: "unavailable" });

    stripe.subscriptionOutage = true;
    await assert.rejects(client.getSubscription("sub_hub"));
  });

  it("ignores webhook events for non-Hub subscriptions without reporting a failure", async () => {
    const webhookSecret = "whsec_local_test";
    const database = createMemoryDatabase();
    const billingClient = createStripeBillingClient("sk_test_local", { apiBaseUrl });
    const billing = composeBilling({
      config: { stripeSecretKey: "sk_test_local", stripeWebhookSecret: webhookSecret },
      database,
      catalogSource: {
        listProducts: () => Promise.resolve([]),
        listPrices: () => Promise.resolve([]),
      },
      billingClient,
      seatUsage: () => Promise.resolve(1),
    });
    const reconcileSpy = vi.spyOn(database, "reconcileOrganizationBilling");
    const lockSpy = vi.spyOn(database, "withAdvisoryLock");
    const infoSpy = vi.spyOn(logger, "info");
    stripe.setSubscription({
      id: "sub_sponsor",
      object: "subscription",
      customer: "cus_sponsor",
      status: "active",
      cancel_at_period_end: false,
      metadata: {},
      items: {
        object: "list",
        data: [
          {
            id: "si_sponsor",
            price: { id: "price_sponsor_monthly" },
            quantity: 1,
            current_period_end: 1_893_456_000,
          },
        ],
      },
    });

    try {
      for (const [type, object] of [
        ["customer.subscription.updated", { id: "sub_sponsor", object: "subscription" }],
        [
          "checkout.session.completed",
          { id: "cs_sponsor", object: "checkout.session", subscription: "sub_sponsor" },
        ],
      ] as const) {
        const result = await runWithFailureTracking(async () => {
          const response = await billing.handleWebhook(signedWebhook(webhookSecret, type, object));
          return { status: response.status, reported: failureWasReported() };
        });
        assert.equal(result.status, 200, `${type} should return 200`);
        assert.equal(result.reported, false, `${type} should not report a failure`);
      }

      assert.equal(reconcileSpy.mock.calls.length, 0);
      assert.equal(lockSpy.mock.calls.length, 0);
      assert.equal(infoSpy.mock.calls.length, 2);
    } finally {
      reconcileSpy.mockRestore();
      lockSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});

function signedWebhook(secret: string, type: string, object: Record<string, unknown>): Request {
  const payload = JSON.stringify({
    id: `evt_${type}`,
    type,
    data: { object },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return new Request("http://hub.test/api/billing/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${signature}`,
    },
    body: payload,
  });
}
