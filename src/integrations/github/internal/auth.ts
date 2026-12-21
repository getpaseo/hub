import type { AuthGrantIR, IntegrationAuthSlot } from "@getpaseo/workflows";
import {
  AuthoredGitHubAuthoritySchema,
  compileGitHubAuthority,
  type CompiledGitHubAuthority,
} from "../../../config/github-authority.js";
import type { ExecutionAuthority } from "../../../execution-authority/index.js";

/** Issues and revokes durable token leases; revocation keeps working across a Hub restart. */
export type GitHubWorkflowCredentials = Pick<
  ExecutionAuthority,
  "leaseGitHubToken" | "revokeLease"
>;

/**
 * The `auth.github` grant of a `version: 2` step. It is the `run:` step's `github` authority,
 * except that `repositories` is required: a workflow has no trigger repository to default to.
 */
export const GitHubAuthGrantSchema = AuthoredGitHubAuthoritySchema.extend({
  repositories: AuthoredGitHubAuthoritySchema.shape.repositories.unwrap(),
}).superRefine((grant, ctx) => {
  try {
    compileGitHubAuthority(grant, "auth.github");
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "invalid GitHub grant",
    });
  }
});

export function createGitHubAuthSlot(credentials: GitHubWorkflowCredentials): IntegrationAuthSlot {
  return {
    grantSchema: GitHubAuthGrantSchema,
    async mint(grant, ctx) {
      const authority = compileGrant(grant);
      const lease = await credentials.leaseGitHubToken({
        organizationId: ctx.scopeId,
        connectionSlug: authority.connection,
        repositories: authority.repositories,
        permissions: authority.permissions,
        durationMs: authority.durationMs,
      });
      return { leaseId: lease.leaseId, env: lease.env, expiresAt: new Date(lease.expiresAt) };
    },
    revoke: (leaseId) => credentials.revokeLease(leaseId),
  };
}

function compileGrant(
  grant: AuthGrantIR,
): CompiledGitHubAuthority & { repositories: readonly string[] } {
  const parsed = GitHubAuthGrantSchema.parse(grant);
  return {
    ...compileGitHubAuthority(parsed, "auth.github"),
    repositories: parsed.repositories,
  };
}
