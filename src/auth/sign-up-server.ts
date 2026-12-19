import { isDisposableEmailError } from "./disposable-email-error.js";
import { isAPIError } from "better-auth/api";
import { respondWithFailure } from "../failures/index.js";
import type { Err } from "../contract/respond.js";
import { CAPTCHA_REJECTED_CODE, CAPTCHA_RESPONSE_HEADER } from "./turnstile.js";

/**
 * The browser's request headers with the widget's token as Better Auth reads it from a raw
 * sign-up. A header the browser sent itself never stands in for the form's token.
 */
export function signUpHeaders(requestHeaders: Headers, captchaToken: string | undefined): Headers {
  const headers = new Headers(requestHeaders);
  headers.delete(CAPTCHA_RESPONSE_HEADER);
  if (captchaToken !== undefined) headers.set(CAPTCHA_RESPONSE_HEADER, captchaToken);
  return headers;
}

export function signUpFailure(error: unknown): Err {
  const context = { operation: "auth.sign_up", component: "auth" } as const;
  if (isAPIError(error) && error.body?.code === CAPTCHA_REJECTED_CODE) {
    return respondWithFailure(
      error,
      context,
      { fallback: "Hub couldn't verify that you're human. Complete the check and submit again" },
      { kind: "validation" },
    );
  }
  if (isDisposableEmailError(error)) {
    return respondWithFailure(error, context, { fallback: error.message }, { kind: "validation" });
  }
  return respondWithFailure(error, context, {
    fallback:
      "Hub couldn't create the account. Check the invitation and registration settings, then submit again.",
  });
}
