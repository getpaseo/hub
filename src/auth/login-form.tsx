import type { FormEvent } from "react";

import { AuthForm } from "../components/app/auth-form.js";
import { FormField } from "../components/app/form-field.js";
import { TurnstileWidget } from "./turnstile-widget.js";
import type { TurnstileCheck } from "./use-sign-up-check.js";

export function LoginForm({
  mode,
  busy,
  onSubmit,
  onSwitchMode,
  emailValue,
  emailReadOnly = false,
  turnstile,
}: {
  mode: "signIn" | "signUp";
  busy: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /**
   * The other side of the same decision, under the submit: "Create an account" under "Sign in",
   * "Sign in" under "Create account". Absent when this Hub admits no new accounts.
   */
  onSwitchMode?: () => void;
  emailValue?: string;
  emailReadOnly?: boolean;
  /** Present only where this Hub asks sign-up for a Turnstile check; sign-in never shows one. */
  turnstile?: TurnstileCheck;
}) {
  const prefix = mode === "signIn" ? "sign-in" : "sign-up";
  const action = mode === "signIn" ? "Sign in" : "Create account";
  const emailProps: {
    value?: string;
    defaultValue?: string;
    readOnly?: boolean;
  } = {};
  if (emailValue !== undefined) {
    if (emailReadOnly) {
      emailProps.value = emailValue;
      emailProps.readOnly = true;
    } else {
      emailProps.defaultValue = emailValue;
    }
  }
  return (
    <AuthForm
      label={action}
      busy={busy}
      submitLabel={action}
      onSubmit={onSubmit}
      {...(onSwitchMode === undefined
        ? {}
        : {
            secondaryLabel: mode === "signIn" ? "Create an account" : "Sign in",
            onSecondary: onSwitchMode,
          })}
    >
      {mode === "signUp" && (
        <FormField
          kind="text"
          label="Name"
          name="name"
          id={`${prefix}-name`}
          autoComplete="name"
          required
        />
      )}
      <FormField
        label="Email"
        name="email"
        id={`${prefix}-email`}
        kind="email"
        autoComplete="email"
        {...emailProps}
        required
      />
      <FormField
        label="Password"
        name="password"
        id={`${prefix}-password`}
        kind="password"
        autoComplete={mode === "signIn" ? "current-password" : "new-password"}
        minLength={12}
        required
      />
      {mode === "signUp" && turnstile !== undefined && (
        <TurnstileWidget
          key={turnstile.attempt}
          siteKey={turnstile.siteKey}
          onToken={turnstile.onToken}
        />
      )}
    </AuthForm>
  );
}
