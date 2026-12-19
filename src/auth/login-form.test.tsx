import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { LoginForm } from "./login-form.js";
import { INITIAL_SIGN_UP_CHECK, submitSignUp } from "./use-sign-up-check.js";

const noop = () => undefined;
const turnstile = { siteKey: "site-key", attempt: 0, onToken: noop };

function form(mode: "signIn" | "signUp", withTurnstile: boolean): string {
  return renderToStaticMarkup(
    <LoginForm
      mode={mode}
      busy={false}
      onSubmit={noop}
      {...(withTurnstile ? { turnstile } : {})}
    />,
  );
}

describe("the Turnstile check on the account form", () => {
  it("sits in the sign-up form when this Hub asks for one", () => {
    assert.match(form("signUp", true), /aria-label="Human verification"/u);
  });

  it("never appears on sign-in, even when this Hub asks for one", () => {
    assert.doesNotMatch(form("signIn", true), /Human verification/u);
  });

  it("is absent when this Hub does not ask for one", () => {
    assert.doesNotMatch(form("signUp", false), /Human verification/u);
  });
});

describe("the Turnstile token across sign-up attempts", () => {
  const waiting = INITIAL_SIGN_UP_CHECK;
  const earned = { ...INITIAL_SIGN_UP_CHECK, token: "token-1" };

  it("holds back a submit that comes before the check is done, and says so", () => {
    const submission = submitSignUp(waiting, true);
    assert.equal(submission.fields, undefined);
    assert.equal(submission.state.early, true);
    assert.equal(submission.state.attempt, 0);
  });

  it("sends the token once and asks for a fresh check before the next attempt", () => {
    const first = submitSignUp(earned, true);
    assert.deepEqual(first.fields, { captchaToken: "token-1" });
    assert.equal(first.state.token, undefined);
    assert.equal(first.state.attempt, 1);
    assert.equal(submitSignUp(first.state, true).fields, undefined);
  });

  it("never holds sign-in to a check", () => {
    const submission = submitSignUp(waiting, false);
    assert.deepEqual(submission.fields, {});
    assert.deepEqual(submission.state, waiting);
  });
});
