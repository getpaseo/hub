import { readTurnstile } from "../../auth/turnstile.js";
import type { Turnstile } from "../../auth/turnstile.js";
import { startSiteVerify } from "../../test-utils/site-verify.js";

/** The token the journey's widget hands out for a passed check. */
const HUMAN_TOKEN = "e2e-human";

export interface BrowserTurnstile {
  /** What the auth server is given: Turnstile when the environment asks for it, nothing when not. */
  authOptions: { turnstile?: Turnstile };
  close(): Promise<void>;
}

/**
 * Turnstile as the instance environment configures it, checked against a siteverify that runs
 * here instead of at Cloudflare. Like Cloudflare's, it accepts a token once: asking about the same
 * token twice fails the second sign-up. Nothing runs when the environment leaves Turnstile off.
 */
export async function startBrowserTurnstile(
  environment: Record<string, string | undefined>,
): Promise<BrowserTurnstile> {
  const configured = readTurnstile(environment);
  if (configured === undefined) return { authOptions: {}, close: () => Promise.resolve() };
  let humanTokenUsed = false;
  const siteVerify = await startSiteVerify({
    secret: configured.secretKey,
    accepts: (token) => {
      if (token !== HUMAN_TOKEN || humanTokenUsed) return false;
      humanTokenUsed = true;
      return true;
    },
  });
  return {
    authOptions: { turnstile: { ...configured, siteVerifyUrl: siteVerify.url } },
    close: () => siteVerify.close(),
  };
}
