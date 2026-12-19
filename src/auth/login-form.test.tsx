import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { LoginForm } from "./login-form.js";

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
