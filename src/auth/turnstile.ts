import type { AuthContext } from "better-auth";
import { APIError } from "better-auth/api";
import { captcha } from "better-auth/plugins";

/**
 * Cloudflare Turnstile on email sign-up, and nowhere else. Sign-in, password reset, provider
 * sign-in, CLI login and every machine credential stay open to a caller with no widget.
 */
export interface Turnstile {
  /** Shown to the browser, which renders the widget with it. */
  siteKey: string;
  /** Held by Hub, which sends it to Cloudflare with each token. Never reaches the browser. */
  secretKey: string;
  /** Where tokens are verified. Cloudflare's endpoint unless a test stands in for it. */
  siteVerifyUrl?: string;
}

export const CAPTCHA_REJECTED_CODE = "CAPTCHA_REJECTED";
export const CAPTCHA_RESPONSE_HEADER = "x-captcha-response";

const SIGN_UP_PATH = "/sign-up/email";
const SITE_KEY_VARIABLE = "PASEO_HUB_TURNSTILE_SITE_KEY";
const SECRET_KEY_VARIABLE = "PASEO_HUB_TURNSTILE_SECRET_KEY";

/**
 * Reads Turnstile's keys from the environment. Both or neither: a site key without its secret
 * would put a widget on the sign-up card whose tokens Hub can never verify, and a secret without
 * a site key would turn sign-up away with nothing for the visitor to complete.
 */
export function readTurnstile(
  environment: Record<string, string | undefined>,
): Turnstile | undefined {
  const siteKey = environment[SITE_KEY_VARIABLE]?.trim() ?? "";
  const secretKey = environment[SECRET_KEY_VARIABLE]?.trim() ?? "";
  if (siteKey.length === 0 && secretKey.length === 0) return undefined;
  if (siteKey.length === 0 || secretKey.length === 0) {
    throw new Error(`${SITE_KEY_VARIABLE} and ${SECRET_KEY_VARIABLE} must be supplied together`);
  }
  return { siteKey, secretKey };
}

/**
 * Better Auth checks a captcha when a request comes in over HTTP. A call through its in-process
 * API never passes that door, so the browser's sign-up asks the same plugin to verify the same
 * header here, and both entry points are held to one check.
 */
export class SignUpCaptcha {
  readonly plugin;
  private context: AuthContext | undefined;

  constructor(
    turnstile: Turnstile,
    private readonly baseURL: string,
  ) {
    const checker = captcha({
      provider: "cloudflare-turnstile",
      secretKey: turnstile.secretKey,
      endpoints: [SIGN_UP_PATH],
      ...(turnstile.siteVerifyUrl === undefined
        ? {}
        : { siteVerifyURLOverride: turnstile.siteVerifyUrl }),
    });
    // Better Auth hands each plugin its context while it initialises; verifying needs it.
    this.plugin = {
      ...checker,
      init: (context: AuthContext) => {
        this.context = context;
      },
    };
  }

  /** Throws unless the caller's captcha header carries a token Cloudflare accepts. */
  async verify(headers: Headers): Promise<void> {
    if (this.context === undefined) throw new Error("captcha verified before auth initialised");
    const request = new Request(new URL(`/api/auth${SIGN_UP_PATH}`, this.baseURL), {
      method: "POST",
      headers,
    });
    const verdict = await this.plugin.onRequest(request, this.context);
    if (verdict === undefined || !("response" in verdict)) return;
    throw new APIError("FORBIDDEN", {
      message: "captcha verification failed",
      code: CAPTCHA_REJECTED_CODE,
    });
  }
}
