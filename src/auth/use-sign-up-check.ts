import { useCallback, useMemo, useState } from "react";

/** What the sign-up form needs to show Turnstile: the site key, and where its token goes. */
export interface TurnstileCheck {
  siteKey: string;
  /** Changes after each sign-up attempt, so the form shows a fresh check for the next one. */
  attempt: number;
  onToken: (token: string | undefined) => void;
}

const PROMPT = "Complete the verification to create your account";

/** The check's whole life: the token the visitor has earned, the attempt it belongs to, and
 * whether a submit has already come too early. */
export interface SignUpCheckState {
  token: string | undefined;
  attempt: number;
  early: boolean;
}

export const INITIAL_SIGN_UP_CHECK: SignUpCheckState = {
  token: undefined,
  attempt: 0,
  early: false,
};

export interface SignUpSubmission {
  state: SignUpCheckState;
  /** The fields the sign-up request carries, or `undefined` when the submit must wait. */
  fields: { captchaToken?: string } | undefined;
}

/**
 * One submit, start to finish. A token is good for one sign-up, so submitting takes it: the state
 * that comes back holds no token and the next attempt, which is what makes the form show a fresh
 * check. A submit with no token earned yet takes nothing and asks the visitor to finish the check.
 * Where no check is required, a submit passes untouched.
 */
export function submitSignUp(state: SignUpCheckState, required: boolean): SignUpSubmission {
  if (!required) return { state, fields: {} };
  if (state.token === undefined) return { state: { ...state, early: true }, fields: undefined };
  return {
    state: { token: undefined, attempt: state.attempt + 1, early: false },
    fields: { captchaToken: state.token },
  };
}

/**
 * Where a sign-up stands with Turnstile. `active` is whether the visitor is signing up now;
 * sign-in is never held to a check, so an inactive check admits everything and says nothing.
 */
export function useSignUpCheck({
  siteKey,
  active,
}: {
  siteKey: string | undefined;
  active: boolean;
}) {
  const [state, setState] = useState(INITIAL_SIGN_UP_CHECK);
  const heldTo = active ? siteKey : undefined;
  const required = heldTo !== undefined;
  const submit = useCallback(() => {
    const submission = submitSignUp(state, required);
    setState(submission.state);
    return submission.fields;
  }, [required, state]);
  const onToken = useCallback((token: string | undefined) => {
    setState((current) => ({ ...current, token }));
  }, []);
  const formProps = useMemo<{ turnstile?: TurnstileCheck }>(
    () =>
      heldTo === undefined
        ? {}
        : { turnstile: { siteKey: heldTo, attempt: state.attempt, onToken } },
    [heldTo, state.attempt, onToken],
  );
  return {
    /** Spread onto the form: it carries the check only while a sign-up is held to one. */
    formProps,
    /** Takes the token for a submit: the sign-up request's fields, or `undefined` to hold it back. */
    submit,
    prompt: required && state.early && state.token === undefined ? PROMPT : undefined,
  };
}
