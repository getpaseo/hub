import type { QueryHandle } from "../db/runtime/index.js";

/** The credential column an enrollment token records its issuer in. */
const ISSUER_COLUMN = {
  apiKey: "issued_by_api_key_id",
  cliCredential: "issued_by_cli_credential_id",
} as const;

export type EnrollmentIssuerKind = keyof typeof ISSUER_COLUMN;

/**
 * Ends the life of every unused enrollment token the given credentials issued. A revoked
 * credential's pending enrollments must not outlive it, so each revocation path calls this
 * inside the transaction that revokes.
 */
export async function expireUnusedEnrollmentTokens(
  client: QueryHandle,
  organizationId: string,
  issuer: { kind: EnrollmentIssuerKind; credentialIds: readonly string[] },
): Promise<void> {
  await client.query(
    `update daemon_enrollment_tokens
     set expires_at = least(expires_at, now())
     where organization_id = $1 and consumed_at is null
       and ${ISSUER_COLUMN[issuer.kind]} = any($2::uuid[])`,
    [organizationId, issuer.credentialIds],
  );
}
