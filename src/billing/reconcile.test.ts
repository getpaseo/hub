import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import type { Database } from "../db/types.js";
import { normalizeStoredEntitlements } from "../entitlements/catalog.js";
import { failureWasReported, runWithFailureTracking } from "../failures/index.js";
import { logger } from "../logger.js";
import { composeBilling, type BillingRuntime } from "./index.js";
import { signedStripeWebhook } from "./test-fixture.js";
import type { BillingPlanPresentations } from "./plan-presentation.js";
import type {
  StripeCatalogPrice,
  StripeCatalogProduct,
  StripeCatalogSource,
} from "./stripe-catalog-source.js";
import type {
  ChangeSubscriptionPriceInput,
  ReportSeatQuantityInput,
  StripeBillingClient,
  StripeSubscriptionLookup,
  StripeSubscriptionState,
} from "./stripe-billing-client.js";

// The reconciliation half of the money path: a subscription webhook converges the organization's
// entitlements onto the subscription's live state, idempotently, and stamps Free when it ends.
// Signature verification runs for real (HMAC over `${timestamp}.${payload}` with the webhook
// secret), the same scheme Stripe uses, so nothing here mocks the SDK.
//
// The three products below are synthetic: reconciliation has to converge across plan changes, and
// Hub sells one plan today. The catalog a customer actually sees is fixed at the public boundary
// (`public-catalog.test.ts`) and mirrored for E2E in `src/e2e/harness/browser-billing.ts`.

const WEBHOOK_SECRET = "whsec_reconcile_test";

const FREE_PRODUCT = "prod_free";
const SOLO_PRODUCT = "prod_solo";
const TEAM_PRODUCT = "prod_team";
const FREE_PRICE = "price_free_monthly";
const SOLO_PRICE = "price_solo_monthly";
const TEAM_PRICE = "price_team_monthly";

const TEST_PLAN_PRESENTATIONS: BillingPlanPresentations = Object.fromEntries(
  ["free", "solo", "team"].map((slug) => [
    slug,
    {
      name: `${slug[0]?.toUpperCase()}${slug.slice(1)}`,
      features: [],
      priceTooltips: { monthly: null, annual: null },
    },
  ]),
);

const PRODUCTS: StripeCatalogProduct[] = [
  {
    id: FREE_PRODUCT,
    name: "Free",
    active: true,
    metadata: {
      paseo_plan: "true",
      paseo_plan_slug: "free",
      ent_seats_max: "1",
      ent_can_invite: "false",
      ent_executions_monthly_limit: "0",
    },
  },
  {
    id: SOLO_PRODUCT,
    name: "Solo",
    active: true,
    metadata: {
      paseo_plan: "true",
      paseo_plan_slug: "solo",
      ent_seats_max: "unlimited",
      ent_can_invite: "true",
      ent_executions_monthly_limit: "2000",
    },
  },
  {
    id: TEAM_PRODUCT,
    name: "Team",
    active: true,
    metadata: {
      paseo_plan: "true",
      paseo_plan_slug: "team",
      ent_seats_max: "unlimited",
      ent_can_invite: "true",
      ent_executions_monthly_limit: "unlimited",
    },
  },
];

function price(id: string, productId: string, lookupKey: string): StripeCatalogPrice {
  return {
    id,
    productId,
    lookupKey,
    active: true,
    currency: "usd",
    unitAmount: 0,
    interval: "month",
  };
}

const PRICES: StripeCatalogPrice[] = [
  price(FREE_PRICE, FREE_PRODUCT, "free_monthly"),
  price(SOLO_PRICE, SOLO_PRODUCT, "solo_monthly"),
  price(TEAM_PRICE, TEAM_PRODUCT, "team_monthly"),
];

class FakeCatalogSource implements StripeCatalogSource {
  async listProducts(): Promise<StripeCatalogProduct[]> {
    return PRODUCTS;
  }
  async listPrices(): Promise<StripeCatalogPrice[]> {
    return PRICES;
  }
}

/** A minimal Stripe-subscription server the reconciliation re-reads through. Tests mutate the
 * live state, then deliver a webhook; reconciliation reads the current state, never the payload. */
class FakeBillingClient implements StripeBillingClient {
  private readonly subscriptions = new Map<string, StripeSubscriptionState>();
  private readonly unmanagedSubscriptions = new Set<string>();
  private getSubscriptionError: Error | undefined;

  setSubscription(id: string, organizationId: string, priceId: string, status = "active"): void {
    this.unmanagedSubscriptions.delete(id);
    this.subscriptions.set(id, {
      id,
      customerId: `cus_${organizationId}`,
      organizationId,
      priceId,
      quantity: 1,
      status,
      currentPeriodEnd: new Date("2030-01-01T00:00:00Z"),
      cancelAtPeriodEnd: false,
    });
  }

  setUnmanagedSubscription(id: string): void {
    this.subscriptions.delete(id);
    this.unmanagedSubscriptions.add(id);
  }

  failGetSubscriptionWith(error: Error | undefined): void {
    this.getSubscriptionError = error;
  }

  cancel(id: string): void {
    const state = this.subscriptions.get(id);
    if (state !== undefined) state.status = "canceled";
  }

  setStatus(id: string, status: string): void {
    const state = this.subscriptions.get(id);
    if (state !== undefined) state.status = status;
  }

  async ensureCustomer(): Promise<string> {
    throw new Error("unused");
  }
  async listCustomerSubscriptions(customerId: string): Promise<readonly StripeSubscriptionState[]> {
    const result: StripeSubscriptionState[] = [];
    for (const subscription of this.subscriptions.values()) {
      if (subscription.customerId === customerId) result.push({ ...subscription });
    }
    return result;
  }
  async createCheckoutSession(): Promise<{ url: string }> {
    throw new Error("unused");
  }
  async changeSubscriptionPrice(input: ChangeSubscriptionPriceInput): Promise<void> {
    const state = this.subscriptions.get(input.subscriptionId);
    if (state === undefined) throw new Error("unused");
    state.priceId = input.priceId;
  }
  async reportSeatQuantity(input: ReportSeatQuantityInput): Promise<void> {
    const state = this.subscriptions.get(input.subscriptionId);
    if (state === undefined) throw new Error("unused");
    state.quantity = input.quantity;
  }
  async createBillingPortalSession(): Promise<{ url: string }> {
    throw new Error("unused");
  }
  async getSubscription(subscriptionId: string): Promise<StripeSubscriptionLookup> {
    if (this.getSubscriptionError !== undefined) throw this.getSubscriptionError;
    if (this.unmanagedSubscriptions.has(subscriptionId)) return { kind: "unmanaged" };
    const state = this.subscriptions.get(subscriptionId);
    return state === undefined
      ? { kind: "unavailable" }
      : { kind: "managed", subscription: { ...state } };
  }
}

async function setup(): Promise<{
  database: Database;
  billingClient: FakeBillingClient;
  billing: BillingRuntime;
  seats: { count: number };
}> {
  const database = createMemoryDatabase();
  const billingClient = new FakeBillingClient();
  const seats = { count: 1 };
  const billing = composeBilling({
    config: { stripeSecretKey: "sk_test_fake", stripeWebhookSecret: WEBHOOK_SECRET },
    database,
    catalogSource: new FakeCatalogSource(),
    billingClient,
    seatUsage: () => Promise.resolve(seats.count),
    presentations: TEST_PLAN_PRESENTATIONS,
  });
  await billing.syncCatalog();
  return { database, billingClient, billing, seats };
}

function subscriptionWebhook(type: string, subscriptionId: string): Request {
  return signedStripeWebhook(WEBHOOK_SECRET, `evt_${subscriptionId}_${type}`, type, {
    id: subscriptionId,
    object: "subscription",
  });
}

function checkoutWebhook(sessionId: string, subscriptionId: string): Request {
  return signedStripeWebhook(
    WEBHOOK_SECRET,
    `evt_${sessionId}_checkout.session.completed`,
    "checkout.session.completed",
    { id: sessionId, object: "checkout.session", subscription: subscriptionId },
  );
}

async function grantedSeatsMax(database: Database, organizationId: string): Promise<number | null> {
  const row = await database.getOrganizationEntitlements(organizationId);
  if (row === undefined) throw new Error(`no entitlements for ${organizationId}`);
  return normalizeStoredEntitlements(row.granted).seats.max;
}

describe("subscription webhook reconciliation", () => {
  it("stamps the resolved plan and is idempotent under replay", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);

    const first = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.created", "sub_1"),
    );
    assert.equal(first.status, 200);
    assert.equal(await grantedSeatsMax(database, "org_1"), null); // Solo: unlimited seats
    const row = await database.getOrganizationEntitlements("org_1");
    assert.equal(row?.planId, SOLO_PRODUCT);
    assert.equal((await database.listEntitlementChanges("org_1", 10)).length, 1);

    const replay = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.updated", "sub_1"),
    );
    assert.equal(replay.status, 200);
    // No new stamp: the granted template and provenance are unchanged, so no second audit row.
    assert.equal((await database.listEntitlementChanges("org_1", 10)).length, 1);
  });

  it("re-stamps a plan change from the live subscription state", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));

    await billingClient.changeSubscriptionPrice({ subscriptionId: "sub_1", priceId: TEAM_PRICE });
    const updated = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.updated", "sub_1"),
    );
    assert.equal(updated.status, 200);
    const row = await database.getOrganizationEntitlements("org_1");
    assert.equal(row?.planId, TEAM_PRODUCT);
  });

  it("stamps Free on terminal cancellation so paid entitlements do not survive", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));
    assert.equal(await grantedSeatsMax(database, "org_1"), null); // Solo

    billingClient.cancel("sub_1");
    const deleted = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.deleted", "sub_1"),
    );
    assert.equal(deleted.status, 200);
    assert.equal(await grantedSeatsMax(database, "org_1"), 1); // Free caps seats
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, FREE_PRODUCT);
  });

  it("grants trialing and active access, revokes canceled and unpaid access, and preserves past_due", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE, "trialing");
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, SOLO_PRODUCT);

    billingClient.setStatus("sub_1", "active");
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.updated", "sub_1"));
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, SOLO_PRODUCT);

    billingClient.setStatus("sub_1", "past_due");
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.updated", "sub_1"));
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, SOLO_PRODUCT);

    billingClient.setStatus("sub_1", "unpaid");
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.updated", "sub_1"));
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, FREE_PRODUCT);
  });

  it("converges a late duplicate onto current live state instead of reverting", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));

    // The plan moved to Team in Stripe (a change), and only afterwards does an older "created"
    // delivery arrive. Because reconciliation re-reads live state under the lock, the late event
    // stamps the current Team plan — it never reverts to the Solo its payload implied.
    await billingClient.changeSubscriptionPrice({ subscriptionId: "sub_1", priceId: TEAM_PRICE });
    const late = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.created", "sub_1"),
    );
    assert.equal(late.status, 200);
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, TEAM_PRODUCT);
  });

  it("asks Stripe to retry when the subscription price is not in the mirror", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", "price_not_mirrored");

    const response = await billing.handleWebhook(
      subscriptionWebhook("customer.subscription.created", "sub_1"),
    );
    assert.equal(response.status, 503);
    // Nothing was stamped: an unresolved active subscription must be revisited, not acknowledged.
    assert.equal(await database.getOrganizationEntitlements("org_1"), undefined);
  });

  it("reports the live seat count on demand and only when it changed", async () => {
    const { billingClient, billing, seats } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));
    const initial = await billingClient.getSubscription("sub_1");
    assert.equal(initial.kind, "managed");
    assert.equal(initial.subscription.quantity, 1); // owner only

    seats.count = 3;
    await billing.reportSeatUsage("org_1");
    const reported = await billingClient.getSubscription("sub_1");
    assert.equal(reported.kind, "managed");
    assert.equal(reported.subscription.quantity, 3);

    // The reported quantity already matches the live count, so the subscription webhook echo
    // reconciles without re-reporting — no ping-pong.
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.updated", "sub_1"));
    const afterEcho = await billingClient.getSubscription("sub_1");
    assert.equal(afterEcho.kind, "managed");
    assert.equal(afterEcho.subscription.quantity, 3);
  });

  it("acknowledges and logs non-Hub subscription webhooks without reporting a failure", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setUnmanagedSubscription("sub_sponsor");
    const reconcileSpy = vi.spyOn(database, "reconcileOrganizationBilling");
    const lockSpy = vi.spyOn(database, "withAdvisoryLock");
    const infoSpy = vi.spyOn(logger, "info");

    try {
      const deliveries = [
        {
          eventId: "evt_sub_sponsor_customer.subscription.updated",
          eventType: "customer.subscription.updated",
          request: subscriptionWebhook("customer.subscription.updated", "sub_sponsor"),
        },
        {
          eventId: "evt_cs_sponsor_checkout.session.completed",
          eventType: "checkout.session.completed",
          request: checkoutWebhook("cs_sponsor", "sub_sponsor"),
        },
      ];
      for (const delivery of deliveries) {
        const result = await runWithFailureTracking(async () => {
          const response = await billing.handleWebhook(delivery.request);
          const body: unknown = await response.json();
          return {
            status: response.status,
            body,
            reported: failureWasReported(),
          };
        });
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { received: true });
        assert.equal(result.reported, false);
      }

      assert.equal(reconcileSpy.mock.calls.length, 0);
      assert.equal(lockSpy.mock.calls.length, 0);
      assert.deepEqual(
        infoSpy.mock.calls,
        deliveries.map(({ eventId, eventType }) => [
          { provider: "stripe", eventId, eventType },
          "billing webhook ignored non-hub subscription",
        ]),
      );
    } finally {
      reconcileSpy.mockRestore();
      lockSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("asks Stripe to retry when a Hub subscription is unavailable or Stripe throws", async () => {
    const { database, billingClient, billing } = await setup();

    const missing = await runWithFailureTracking(async () => {
      const response = await billing.handleWebhook(
        subscriptionWebhook("customer.subscription.updated", "sub_missing"),
      );
      return { status: response.status, reported: failureWasReported() };
    });
    assert.equal(missing.status, 503);
    assert.equal(missing.reported, true);

    billingClient.failGetSubscriptionWith(new Error("stripe temporarily unavailable"));
    const errored = await runWithFailureTracking(async () => {
      const response = await billing.handleWebhook(
        subscriptionWebhook("customer.subscription.updated", "sub_1"),
      );
      return { status: response.status, reported: failureWasReported() };
    });
    assert.equal(errored.status, 503);
    assert.equal(errored.reported, true);
    assert.equal(await database.getOrganizationEntitlements("org_1"), undefined);
  });
});

/**
 * What the billing page is handed after reconciliation. Free is a plan like any other here: an
 * organization that never subscribed, or cancelled back down to it, reads Free rather than a
 * blank. What falls away with the subscription is the Stripe status and anything to manage.
 */
describe("customer-facing subscription view", () => {
  it("names the plan the subscription is on", async () => {
    const { billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));

    const view = await billing.subscriptionSnapshot("org_1");

    assert.equal(view.planSlug, "solo");
    assert.equal(view.planName, "Solo");
    assert.equal(view.status, "active");
    assert.equal(view.manageable, true);
  });

  it("reports Free after cancellation, with nothing left to manage", async () => {
    const { database, billingClient, billing } = await setup();
    billingClient.setSubscription("sub_1", "org_1", SOLO_PRICE);
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.created", "sub_1"));
    billingClient.cancel("sub_1");
    await billing.handleWebhook(subscriptionWebhook("customer.subscription.deleted", "sub_1"));
    assert.equal((await database.getOrganizationEntitlements("org_1"))?.planId, FREE_PRODUCT);

    const view = await billing.subscriptionSnapshot("org_1");

    assert.equal(view.planSlug, "free");
    assert.equal(view.planName, "Free");
    assert.equal(view.status, null);
    assert.equal(view.manageable, false);
  });

  it("reports no plan for an organization that was never stamped", async () => {
    const { billing } = await setup();

    const view = await billing.subscriptionSnapshot("org_never");

    assert.equal(view.planSlug, null);
    assert.equal(view.planName, null);
    assert.equal(view.manageable, false);
  });
});
