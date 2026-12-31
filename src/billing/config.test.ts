import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { readBillingConfig } from "./config.js";

describe("readBillingConfig", () => {
  it("returns undefined when STRIPE_SECRET_KEY is absent", () => {
    assert.equal(readBillingConfig({}), undefined);
  });

  it("returns undefined when STRIPE_SECRET_KEY is blank", () => {
    assert.equal(readBillingConfig({ STRIPE_SECRET_KEY: "   " }), undefined);
  });

  it("returns a config when STRIPE_SECRET_KEY is a standard secret key", () => {
    assert.deepEqual(
      readBillingConfig({
        STRIPE_SECRET_KEY: "sk_test_abc123",
        STRIPE_WEBHOOK_SECRET: "whsec_abc123",
      }),
      { stripeSecretKey: "sk_test_abc123", stripeWebhookSecret: "whsec_abc123" },
    );
  });

  it("returns a config when STRIPE_SECRET_KEY is a restricted key", () => {
    for (const key of ["rk_test_abc123", "rk_live_abc123"]) {
      assert.deepEqual(
        readBillingConfig({
          STRIPE_SECRET_KEY: key,
          STRIPE_WEBHOOK_SECRET: "whsec_abc123",
        }),
        { stripeSecretKey: key, stripeWebhookSecret: "whsec_abc123" },
      );
    }
  });

  it("throws when STRIPE_SECRET_KEY does not start with sk_ or rk_", () => {
    for (const key of ["not-a-stripe-key", "pk_test_abc123", "skabc", "rkabc"]) {
      assert.throws(
        () =>
          readBillingConfig({
            STRIPE_SECRET_KEY: key,
            STRIPE_WEBHOOK_SECRET: "whsec_abc123",
          }),
        /STRIPE_SECRET_KEY is invalid: STRIPE_SECRET_KEY must start with "sk_" or "rk_"/,
      );
    }
  });

  it("throws when STRIPE_WEBHOOK_SECRET is missing", () => {
    assert.throws(
      () => readBillingConfig({ STRIPE_SECRET_KEY: "sk_test_abc123" }),
      /STRIPE_WEBHOOK_SECRET is required/,
    );
  });

  it("throws when STRIPE_WEBHOOK_SECRET does not look like a Stripe webhook secret", () => {
    assert.throws(
      () =>
        readBillingConfig({
          STRIPE_SECRET_KEY: "sk_test_abc123",
          STRIPE_WEBHOOK_SECRET: "not-a-webhook-secret",
        }),
      /STRIPE_WEBHOOK_SECRET is invalid/,
    );
  });
});
