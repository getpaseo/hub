import type { IntegrationAuthSlot } from "@getpaseo/workflows";
import { z } from "zod";
import {
  AuthoredGitHubAuthoritySchema,
  compileGitHubAuthority,
} from "../../../config/github-authority.js";
import type { ExecutionAuthority } from "../../../execution-authority/index.js";

/** Issues and revokes durable token leases; revocation keeps working across a Hub restart. */
export type GitHubWorkflowCredentials = Pick<
  ExecutionAuthority,
  "leaseGitHubToken" | "revokeLease"
>;

/**
 * The `auth.github` grant of a `version: 2` step, parsed into the authority to mint. It is the
 * `run:` step's `github` authority, except that `repositories` is required: a workflow has no
 * trigger repository to default to.
 */
export const GitHubAuthGrantSchema = AuthoredGitHubAuthoritySchema.extend({
  repositories: AuthoredGitHubAuthoritySchema.shape.repositories.unwrap(),
}).transform((grant, ctx) => {
  try {
    return { ...compileGitHubAuthority(grant, "auth.github"), repositories: grant.repositories };
  } catch (error) {
    ctx.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "invalid GitHub grant",
    });
    return z.NEVER;
  }
});

export function createGitHubAuthSlot(credentials: GitHubWorkflowCredentials): IntegrationAuthSlot {
  return {
    grantSchema: GitHubAuthGrantSchema,
    async mint(grant, ctx) {
      const authority = GitHubAuthGrantSchema.parse(grant);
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
