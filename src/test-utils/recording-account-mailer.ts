import type { AccountMailer } from "../auth/account-emails.js";

/** Keeps the links a sign-up or a reset would have emailed, so a test can follow them. */
export class RecordingAccountMailer implements AccountMailer {
  readonly verifications: { url: string }[] = [];
  readonly passwordResets: { url: string }[] = [];

  sendVerificationEmail(email: { url: string }): Promise<void> {
    this.verifications.push({ url: email.url });
    return Promise.resolve();
  }

  sendPasswordReset(email: { url: string }): Promise<void> {
    this.passwordResets.push({ url: email.url });
    return Promise.resolve();
  }
}
