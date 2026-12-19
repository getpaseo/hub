import assert from "node:assert/strict";
import { APIError } from "better-auth/api";
import { describe, it } from "vitest";
import { CAPTCHA_REJECTED_CODE, readTurnstile } from "./turnstile.js";
import { DisposableEmailError } from "./disposable-email-error.js";
import { signUpFailure, signUpHeaders } from "./sign-up-server.js";

describe("Turnstile configuration", () => {
  it("is off when neither key is set", () => {
    assert.equal(readTurnstile({}), undefined);
    assert.equal(
      readTurnstile({ PASEO_HUB_TURNSTILE_SITE_KEY: " ", PASEO_HUB_TURNSTILE_SECRET_KEY: "" }),
      undefined,
    );
  });

  it("is on when both keys are set", () => {
    assert.deepEqual(
      readTurnstile({
        PASEO_HUB_TURNSTILE_SITE_KEY: " site ",
        PASEO_HUB_TURNSTILE_SECRET_KEY: "secret",
      }),
      { siteKey: "site", secretKey: "secret" },
    );
  });

  it("refuses to start with only one key", () => {
    assert.throws(
      () => readTurnstile({ PASEO_HUB_TURNSTILE_SITE_KEY: "site" }),
      /PASEO_HUB_TURNSTILE_SITE_KEY and PASEO_HUB_TURNSTILE_SECRET_KEY must be supplied together/,
    );
    assert.throws(
      () => readTurnstile({ PASEO_HUB_TURNSTILE_SECRET_KEY: "secret" }),
      /PASEO_HUB_TURNSTILE_SITE_KEY and PASEO_HUB_TURNSTILE_SECRET_KEY must be supplied together/,
    );
  });
});

const context = { operation: "auth.sign_up", component: "auth" } as const;

describe("browser sign-up with Turnstile", () => {
  it("carries the widget token to Better Auth as the captcha header", () => {
    const headers = signUpHeaders(new Headers({ origin: "http://localhost:3000" }), "token-1");
    assert.equal(headers.get("x-captcha-response"), "token-1");
    assert.equal(headers.get("origin"), "http://localhost:3000");
  });

  it("never lets the caller's own captcha header stand in for the form's token", () => {
    const incoming = new Headers({ "x-captcha-response": "forged" });
    assert.equal(signUpHeaders(incoming, undefined).has("x-captcha-response"), false);
    assert.equal(signUpHeaders(incoming, "real").get("x-captcha-response"), "real");
  });

  it("tells the visitor to complete the check when the captcha is rejected", () => {
    const rejection = new APIError("FORBIDDEN", {
      message: "Captcha verification failed",
      code: CAPTCHA_REJECTED_CODE,
    });
    assert.deepEqual(signUpFailure(rejection, context), {
      status: "error",
      error: {
        message: "Hub couldn't verify that you're human. Complete the check and submit again",
      },
    });
  });

  it("still reports a disposable address as its own failure", () => {
    assert.deepEqual(signUpFailure(new DisposableEmailError(), context), {
      status: "error",
      error: { message: "Disposable email addresses are not allowed" },
    });
  });

  it("recognizes the rejection after it crosses a bundle boundary and loses its class", () => {
    const crossChunk = Object.assign(new Error("captcha verification failed"), {
      name: "APIError",
      body: { code: CAPTCHA_REJECTED_CODE },
    });
    assert.equal(crossChunk instanceof APIError, false);
    assert.equal(
      signUpFailure(crossChunk, context).status === "error" &&
        signUpFailure(crossChunk, context).error.message.startsWith("Hub couldn't verify"),
      true,
    );
  });
});
