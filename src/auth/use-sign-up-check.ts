import { useCallback, useMemo, useState } from "react";

/** What the sign-up form needs to show Turnstile: the site key, and where its token goes. */
export interface TurnstileCheck {
  siteKey: string;
  /** Changes after each attempt, so the form shows a fresh check for the next one. */
  attempt: number;
  onToken: (token: string | undefined) => void;
}

const PROMPT = "Complete the verification to create your account";

/**
 * Where a sign-up stands with Turnstile: the check the form shows, the token it has earned, and
 * the prompt for a submit that came too early. `active` is whether the visitor is signing up now;
 * sign-in is never held to a check, so an inactive check admits everything and says nothing.
 */
export function useSignUpCheck({
  siteKey,
  active,
  attempt,
}: {
  siteKey: string | undefined;
  active: boolean;
  /** Changes after each attempt, because a token is good for one sign-up. */
  attempt: number;
}) {
  const [token, setToken] = useState<string>();
  const [early, setEarly] = useState(false);
  const required = active && siteKey !== undefined;
  const admits = useCallback(() => {
    const admitted = !required || token !== undefined;
    setEarly(!admitted);
    return admitted;
  }, [required, token]);
  const formProps = useMemo<{ turnstile?: TurnstileCheck }>(
    () => (siteKey === undefined ? {} : { turnstile: { siteKey, attempt, onToken: setToken } }),
    [siteKey, attempt],
  );
  return {
    /** Spread onto the sign-up form: it shows the check only where this Hub asks for one. */
    formProps,
    /** Spread into the sign-up request: the token, once the visitor has earned one. */
    signUpFields: token === undefined ? {} : { captchaToken: token },
    admits,
    prompt: required && early && token === undefined ? PROMPT : undefined,
  };
}
