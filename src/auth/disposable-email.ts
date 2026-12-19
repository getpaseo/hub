import { disposableEmailBlocklistSet } from "disposable-email-domains-js";

/**
 * Throwaway domains Hub blocks before the upstream list catches up. Add a domain here the day a
 * scanner uses it; subdomains are covered too. Remove it once `disposable-email-domains-js` lists it.
 */
const EXTRA_DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set<string>();

const BLOCKED_DOMAINS: ReadonlySet<string> = new Set([
  ...disposableEmailBlocklistSet(),
  ...EXTRA_DISPOSABLE_EMAIL_DOMAINS,
]);

/**
 * Whether `email` belongs to a known throwaway-mail domain. A blocked domain blocks its
 * subdomains; a parent of a blocked domain is never blocked, and a bare top-level label never matches.
 */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at === -1) return false;
  const labels = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "")
    .split(".");
  return labels.slice(0, -1).some((_, start) => BLOCKED_DOMAINS.has(labels.slice(start).join(".")));
}
