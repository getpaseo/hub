import { isDisposableEmailDomain } from "disposable-email-domains-js";

/**
 * Throwaway domains Hub blocks before the upstream list catches up. Add a domain here the day a
 * scanner uses it; subdomains are covered too. Remove it once `disposable-email-domains-js` lists it.
 */
const EXTRA_DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set<string>();

/**
 * Whether `email` belongs to a known throwaway-mail domain. A blocked domain blocks its
 * subdomains; a parent of a blocked domain is never blocked.
 */
export function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at === -1) return false;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/u, "");
  return isDisposableEmailDomain(domain) || isUnderExtraDomain(domain);
}

function isUnderExtraDomain(domain: string): boolean {
  const labels = domain.split(".");
  return labels.some((_, start) =>
    EXTRA_DISPOSABLE_EMAIL_DOMAINS.has(labels.slice(start).join(".")),
  );
}
