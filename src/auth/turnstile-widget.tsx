import { useEffect, useRef, useState } from "react";

import { loadTurnstile, type TurnstileApi } from "./turnstile-script.js";

/**
 * Cloudflare's check, inside the sign-up form. It reports a token once the visitor passes, and
 * `undefined` whenever that token stops being good: it expired, the check errored, or the form
 * left the screen. A token is good for one sign-up, so the form mounts a fresh widget (a new
 * `key`) after each attempt instead of reusing this one.
 */
export function TurnstileWidget({
  siteKey,
  onToken,
}: {
  siteKey: string;
  onToken: (token: string | undefined) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let rendered: { turnstile: TurnstileApi; widgetId: string } | undefined;
    const mount = async () => {
      try {
        const turnstile = await loadTurnstile();
        const host = container.current;
        if (cancelled || host === null) return;
        const widgetId = turnstile.render(host, {
          sitekey: siteKey,
          theme: "dark",
          size: "flexible",
          "response-field": false,
          callback: onToken,
          "expired-callback": () => onToken(undefined),
          "error-callback": () => {
            onToken(undefined);
            turnstile.reset(widgetId);
          },
        });
        rendered = { turnstile, widgetId };
      } catch {
        if (!cancelled) setUnavailable(true);
      }
    };
    void mount();
    return () => {
      cancelled = true;
      onToken(undefined);
      rendered?.turnstile.remove(rendered.widgetId);
    };
  }, [siteKey, onToken]);
  return (
    <div role="group" aria-label="Human verification" className="grid gap-2">
      <div ref={container} className="min-h-16" />
      {unavailable ? (
        <p role="alert" className="text-sm text-destructive">
          Hub couldn't load the verification. Check your connection and reload the page
        </p>
      ) : null}
    </div>
  );
}
