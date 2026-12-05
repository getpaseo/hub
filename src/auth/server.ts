import { betterAuth } from "better-auth";
import { APIError, getOAuthState } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { z } from "zod";
import * as schema from "../db/schema.js";
import type { DatabaseRuntime } from "../db/runtime/index.js";
import type { Locks } from "../db/runtime/locks/index.js";
import { OrganizationApiKeys } from "./api-keys.js";
import { OrganizationCliCredentials } from "./cli-credentials.js";
import { PublicCredentialAuthenticator } from "./public-credentials.js";
import {
  InstanceSetup,
  type InitialOperator,
  type InstanceClaim,
} from "../instance-setup/index.js";
import {
  defaultInstanceAuthPolicy,
  PASSWORD_MIN_LENGTH,
  type InstanceAuthPolicy,
} from "./instance-policy.js";
import { RegistrationAdmission, RegistrationAdmissionError } from "./registration-admission.js";
import type {
  OrganizationResourceReader,
  OrganizationResources,
} from "../organizations/resources.js";
import {
  OrganizationAccess,
  type AccountAccessValue,
  type AccountSession,
  type OrganizationAccessValue,
} from "./organization-access.js";
import { paseoOrganizationPlugin } from "./organization-policy.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  UNLIMITED_PROVISIONING,
  type ProvisioningEntitlementResolver,
} from "../organizations/provisioning.js";
import { InstanceAppOnboarding } from "../instance-setup/app-onboarding.js";
import { TRUSTED_REQUEST_ORIGIN_HEADER } from "../http/request-origin.js";
import type { InvitationMailer } from "../invitations/index.js";
import type { AccountMailer } from "./account-emails.js";
import { configuredSocialProviders, type SocialSignIn } from "./social-sign-in.js";

export interface AuthServer {
  handle(request: Request): Promise<Response>;
  browserAccount?(request: Request): Promise<Response>;
  signInEmail?(
    data: { email: string; password: string; invitation?: string | undefined },
    headers: Headers,
    responseHeaders?: Headers,
  ): Promise<"complete">;
  signUpEmail?(
    data: { name: string; email: string; password: string },
    headers: Headers,
    invitationId?: string,
    responseHeaders?: Headers,
  ): Promise<"complete" | "verificationRequired">;
  sendVerificationEmail?(email: string, headers: Headers, invitationId?: string): Promise<void>;
  requestPasswordReset?(email: string, headers: Headers): Promise<void>;
  resetPassword?(
    data: { token: string; newPassword: string },
    headers: Headers,
    responseHeaders?: Headers,
  ): Promise<void>;
  signOut?(headers: Headers, responseHeaders?: Headers): Promise<void>;
  changePassword?(
    data: { currentPassword: string; newPassword: string },
    headers: Headers,
    responseHeaders?: Headers,
  ): Promise<void>;
  /** Creates the first operator on a pristine instance and signs the browser in. */
  claimInstance?(
    operator: InitialOperator,
    headers: Headers,
    responseHeaders?: Headers,
  ): Promise<InstanceClaim>;
  completeAppOnboarding?(request: Request): Promise<void>;
  resources(
    request: Request,
    organizations: OrganizationResources,
  ): Promise<OrganizationResourceReader>;
  resolveOrganizationAccess(request: Request): Promise<OrganizationAccessValue>;
  resolveAccount(request: Request): Promise<AccountAccessValue>;
  rejectCookieMutation(request: Request): Response | undefined;
  initialize?(): Promise<void>;
  apiKeys?: OrganizationApiKeys;
  cliCredentials?: OrganizationCliCredentials;
  publicCredentials?: PublicCredentialAuthenticator;
  close(): Promise<void>;
}

export interface AuthServerOptions {
  database: DatabaseRuntime;
  locks: Locks;
  /** Owned by the composition root, injected here — auth consumes entitlements, never owns them. */
  entitlements: EntitlementsService;
  secret: string;
  baseURL: string;
  policy?: InstanceAuthPolicy;
  trustedClientIpHeader?: string;
  /** How a new organization is provisioned. Defaults to unlimited (self-hosted); the composition
   * root passes a billing-backed resolver when Stripe is configured. */
  provisioningEntitlements?: ProvisioningEntitlementResolver;
  /** Post-commit hook awaited after organization creation. Integration failures must never fail
   * or roll back the successfully created organization. Undefined self-hosted. */
  /** Post-commit hook fired when a membership change alters an organization's seat count. The
   * composition root wires billing's seat-quantity reporter here; undefined self-hosted. */
  onMembershipChanged?: (organizationId: string) => Promise<void>;
  /** Optional post-commit delivery for organization invitations. */
  invitationMailer?: InvitationMailer;
  /** Optional account email delivery. Configured public instances require verification. */
  accountMailer?: AccountMailer;
  /** Identity providers people may sign in with. Absent providers expose no route. */
  socialSignIn?: SocialSignIn;
}

const sessionSchema = z.object({
  session: z
    .object({
      id: z.string(),
      userId: z.string(),
      activeOrganizationId: z.string().nullable().optional(),
    })
    .passthrough(),
  user: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      mustChangePassword: z.boolean().optional(),
      isInstanceOperator: z.boolean().optional(),
    })
    .passthrough(),
});

const RAW_PRODUCT_PATHS = new Set([
  "/api/auth/get-session",
  "/api/auth/sign-up/email",
  "/api/auth/sign-in/email",
  "/api/auth/sign-out",
  "/api/auth/change-password",
  "/api/auth/verify-email",
]);
const SOCIAL_SIGN_IN_PATH = "/api/auth/sign-in/social";
const SOCIAL_SIGN_IN_FAILURE_PAGE = "/";

export function createAuthServer(options: AuthServerOptions): AuthServer {
  const database = options.database.drizzle();
  const policy = options.policy ?? defaultInstanceAuthPolicy();
  const provisioningEntitlements =
    options.provisioningEntitlements ?? (() => Promise.resolve(UNLIMITED_PROVISIONING));
  const apiKeys = new OrganizationApiKeys(options.database, options.locks);
  const cliCredentials = new OrganizationCliCredentials(options.database);
  const publicCredentials = new PublicCredentialAuthenticator(apiKeys, cliCredentials);
  const registration = new RegistrationAdmission(options.database, options.locks, policy);
  const instanceSetup = new InstanceSetup({
    database: options.database,
    policy,
    provisioningEntitlements,
  });
  const appOnboarding = new InstanceAppOnboarding(options.database);
  const accountMailer = options.accountMailer;
  const socialSignIn = options.socialSignIn ?? {};
  const socialProviders = configuredSocialProviders(socialSignIn);
  const socialCallbackPaths = new Set(
    socialProviders.map((provider) => `/api/auth/callback/${provider}`),
  );
  const authSchema = {
    user: schema.users,
    session: schema.sessions,
    account: schema.accounts,
    verification: schema.verifications,
    organization: schema.organizations,
    member: schema.members,
    invitation: schema.invitations,
  };
  const auth = betterAuth({
    baseURL: options.baseURL,
    secret: options.secret,
    ...(options.trustedClientIpHeader === undefined
      ? {}
      : {
          advanced: {
            ipAddress: {
              ipAddressHeaders: [options.trustedClientIpHeader],
            },
          },
        }),
    database: drizzleAdapter(database, { provider: "pg", schema: authSchema }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN_LENGTH,
      requireEmailVerification: accountMailer !== undefined,
      revokeSessionsOnPasswordReset: true,
      ...(accountMailer === undefined
        ? {}
        : { sendResetPassword: (email) => accountMailer.sendPasswordReset(email) }),
    },
    ...(accountMailer === undefined
      ? {}
      : {
          emailVerification: {
            autoSignInAfterVerification: true,
            sendOnSignIn: true,
            sendVerificationEmail: (email: Parameters<AccountMailer["sendVerificationEmail"]>[0]) =>
              accountMailer.sendVerificationEmail(email),
          },
        }),
    socialProviders: socialSignIn,
    // A callback that cannot recover the page it started from lands on the sign-in card, which
    // reads the error, instead of Better Auth's error route.
    onAPIError: { errorURL: SOCIAL_SIGN_IN_FAILURE_PAGE },
    account: {
      accountLinking: {
        enabled: true,
        // No provider is trusted by name. Linking takes the provider's proof that this person
        // owns the email now and the account owner's proof of the same thing in Hub.
        requireLocalEmailVerified: true,
      },
    },
    databaseHooks: {
      user: {
        create: {
          // Email sign-up is admitted before Better Auth sees it, under the invitation lock. Every
          // other account Better Auth creates comes from a provider, and is admitted here.
          before: async (user, context) => {
            if (context?.path === "/sign-up/email") return;
            const admitted = await registration.admits(
              user.email,
              invitationInReturnPath(await socialReturnPath(context), options.baseURL),
            );
            if (!admitted) throw new APIError("FORBIDDEN", { message: "registration closed" });
          },
        },
      },
    },
    user: {
      additionalFields: {
        mustChangePassword: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
        // The instance operator flag: read into the session so cross-org operator authorization
        // resolves from it. Granted only by instance setup or SQL — never client input — so
        // `input: false` keeps it off every sign-up/update body. Threaded like mustChangePassword.
        isInstanceOperator: {
          type: "boolean",
          defaultValue: false,
          input: false,
          returned: true,
        },
      },
    },
    plugins: [paseoOrganizationPlugin()],
  });
  const sessions = {
    async read(headers: Headers): Promise<AccountSession | undefined> {
      const value = await auth.api.getSession({ headers });
      const parsed = sessionSchema.safeParse(value);
      if (!parsed.success) return undefined;
      return {
        sessionId: parsed.data.session.id,
        userId: parsed.data.user.id,
        name: parsed.data.user.name,
        email: parsed.data.user.email,
        activeOrganizationId: parsed.data.session.activeOrganizationId ?? null,
        mustChangePassword: parsed.data.user.mustChangePassword ?? false,
        isInstanceOperator: parsed.data.user.isInstanceOperator ?? false,
      };
    },
  };
  const access = new OrganizationAccess({
    pool: options.database,
    locks: options.locks,
    sessions,
    baseURL: options.baseURL,
    policy,
    socialProviders,
    apiKeys,
    cliCredentials,
    entitlements: options.entitlements,
    instanceSetup,
    appOnboarding,
    provisioningEntitlements,
    ...(options.onMembershipChanged === undefined
      ? {}
      : { onMembershipChanged: options.onMembershipChanged }),
    ...(options.invitationMailer === undefined
      ? {}
      : { invitationMailer: options.invitationMailer }),
  });
  const browserOrigin = new URL(options.baseURL).origin;

  return {
    handle(request) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/api/auth/paseo/")) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return access.handle(request);
      }
      if (path === "/api/auth/sign-up/email") {
        return registration
          .handleSignUp(request, (admittedRequest) => auth.handler(admittedRequest))
          .catch((error: unknown) => {
            if (error instanceof RegistrationAdmissionError) {
              return Response.json({ error: "registration_closed" }, { status: 403 });
            }
            throw error;
          });
      }
      if (path === "/api/auth/change-password") {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return changePassword(request);
      }
      if (path === SOCIAL_SIGN_IN_PATH && socialProviders.length > 0) {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        if (rejected !== undefined) return Promise.resolve(rejected);
        return startSocialSignIn(request);
      }
      if (socialCallbackPaths.has(path)) return finishSocialSignIn(request);
      if (!RAW_PRODUCT_PATHS.has(path) && !path.startsWith("/api/auth/reset-password/")) {
        return Promise.resolve(Response.json({ error: "not_found" }, { status: 404 }));
      }
      return auth.handler(request);
    },
    browserAccount: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/change-password") {
        const rejected = rejectCrossOriginCookieMutation(
          request,
          requestBrowserOrigin(request, browserOrigin),
        );
        return rejected === undefined ? changePassword(request) : Promise.resolve(rejected);
      }
      return access.handle(request);
    },
    async signInEmail(data, headers, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const result = await auth.api.signInEmail({
        body: {
          email: data.email,
          password: data.password,
          callbackURL: accountCallback(options.baseURL, data.invitation),
        },
        headers,
        returnHeaders: true,
      });
      forwardSetCookies(result.headers, responseHeaders);
      return "complete";
    },
    async signUpEmail(data, headers, invitationId, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await registration.withAdmission(data.email, invitationId, async () => {
        const result = await auth.api.signUpEmail({
          body: { ...data, callbackURL: accountCallback(options.baseURL, invitationId) },
          headers,
          returnHeaders: true,
        });
        forwardSetCookies(result.headers, responseHeaders);
      });
      return accountMailer === undefined ? "complete" : "verificationRequired";
    },
    async sendVerificationEmail(email, headers, invitationId) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.sendVerificationEmail({
        body: { email, callbackURL: accountCallback(options.baseURL, invitationId) },
        headers,
      });
    },
    async requestPasswordReset(email, headers) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      await auth.api.requestPasswordReset({
        body: { email, redirectTo: passwordResetCallback(options.baseURL) },
        headers,
      });
    },
    async resetPassword(data, headers, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const result = await auth.api.resetPassword({ body: data, headers, returnHeaders: true });
      forwardSetCookies(result.headers, responseHeaders);
    },
    async claimInstance(operator, headers, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const claim = await instanceSetup.claim(operator);
      if (claim.status !== "claimed") return claim;
      // The account exists and owns the instance the moment the claim commits; signing in here
      // is what turns that into the operator's browser session. A failure past this point costs
      // them a sign-in, never the claim.
      const result = await auth.api.signInEmail({
        body: { email: operator.email, password: operator.password },
        headers,
        returnHeaders: true,
      });
      forwardSetCookies(result.headers, responseHeaders);
      return claim;
    },
    async completeAppOnboarding(request) {
      const rejected = rejectCrossOriginCookieMutation(
        request,
        requestBrowserOrigin(request, browserOrigin),
      );
      if (rejected !== undefined) throw new Error("invalid origin");
      const account = await access.account(request);
      if (!account.isInstanceOperator) throw new Error("forbidden");
      await appOnboarding.complete();
    },
    async signOut(headers, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const result = await auth.api.signOut({ headers, returnHeaders: true });
      forwardSetCookies(result.headers, responseHeaders);
    },
    async changePassword(data, headers, responseHeaders) {
      requireBrowserOrigin(headers, headersBrowserOrigin(headers, browserOrigin));
      const session = await sessions.read(headers);
      if (session === undefined) throw new Error("unauthenticated");
      const result = await auth.api.changePassword({
        body: { ...data, revokeOtherSessions: true },
        headers,
        returnHeaders: true,
      });
      forwardSetCookies(result.headers, responseHeaders);
      await options.database.query(
        `update "user" set must_change_password = false, updated_at = now() where id = $1`,
        [session.userId],
      );
    },
    async resources(request, organizations) {
      return access.resources(request, organizations);
    },
    resolveOrganizationAccess: (request) => access.resolve(request),
    resolveAccount: (request) => access.account(request),
    rejectCookieMutation: (request) =>
      rejectCrossOriginCookieMutation(request, requestBrowserOrigin(request, browserOrigin)),
    initialize: () => instanceSetup.initializeFromPolicy(),
    apiKeys,
    cliCredentials,
    publicCredentials,
    close: () => Promise.resolve(),
  };

  /**
   * Better Auth only checks a sign-in's return URLs when the browser already holds a cookie, so
   * Hub checks them every time: a provider sign-in ends on a page of this Hub or not at all.
   */
  async function startSocialSignIn(request: Request): Promise<Response> {
    const body: unknown = await request
      .clone()
      .json()
      .catch(() => undefined);
    if (!socialSignInBody(options.baseURL).safeParse(body).success) {
      return Response.json({ error: "invalid_sign_in" }, { status: 400 });
    }
    return auth.handler(request);
  }

  /**
   * Better Auth redirects every callback failure it anticipates. One it does not, such as the
   * provider dropping the connection while Hub reads the profile, comes back as a bare 500, so
   * Hub sends the browser to the sign-in card instead.
   */
  async function finishSocialSignIn(request: Request): Promise<Response> {
    const response = await auth.handler(request);
    if (response.status < 500) return response;
    const failure = `${SOCIAL_SIGN_IN_FAILURE_PAGE}?error=internal_server_error`;
    return new Response(null, { status: 302, headers: { location: failure } });
  }

  async function changePassword(request: Request): Promise<Response> {
    const session = await sessions.read(request.headers);
    const body = await request
      .clone()
      .json()
      .then((value: unknown) => value)
      .catch(() => undefined);
    const response =
      typeof body === "object" && body !== null
        ? await auth.handler(
            new Request(request.url, {
              method: "POST",
              headers: request.headers,
              body: JSON.stringify({ ...body, revokeOtherSessions: true }),
            }),
          )
        : await auth.handler(request);
    if (response.ok && session !== undefined) {
      await options.database.query(`update "user" set must_change_password = false where id = $1`, [
        session.userId,
      ]);
    }
    return response;
  }
}

function socialSignInBody(baseURL: string) {
  const returnPath = z.string().refine((value) => isSameOriginPath(value, baseURL));
  return z
    .object({
      callbackURL: returnPath,
      errorCallbackURL: returnPath.optional(),
      newUserCallbackURL: returnPath.optional(),
    })
    .passthrough();
}

/** A path on this Hub, written as a path: `//host` and `/\host` name another origin. */
function isSameOriginPath(value: string, baseURL: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return false;
  try {
    return new URL(value, baseURL).origin === new URL(baseURL).origin;
  } catch {
    return false;
  }
}

/**
 * Where a provider sign-in returns once it finishes: the page that started it. The redirect flow
 * carries it in the OAuth state; Google's ID-token flow sends it with the token.
 */
async function socialReturnPath(context: { body?: unknown } | null): Promise<string | undefined> {
  const fromState = (await getOAuthState())?.callbackURL;
  if (fromState !== undefined) return fromState;
  const body: unknown = context?.body;
  if (typeof body !== "object" || body === null) return undefined;
  const callbackURL: unknown = Reflect.get(body, "callbackURL");
  return typeof callbackURL === "string" ? callbackURL : undefined;
}

function invitationInReturnPath(
  returnPath: string | undefined,
  baseURL: string,
): string | undefined {
  if (returnPath === undefined) return undefined;
  return new URL(returnPath, baseURL).searchParams.get("invitation") ?? undefined;
}

function requestBrowserOrigin(request: Request, fallback: string): string {
  return headersBrowserOrigin(request.headers, fallback);
}

function accountCallback(baseURL: string, invitationId?: string): string {
  const callback = new URL("/", baseURL);
  callback.searchParams.set("auth", "email-verification");
  if (invitationId !== undefined) callback.searchParams.set("invitation", invitationId);
  return callback.toString();
}

function passwordResetCallback(baseURL: string): string {
  const callback = new URL("/", baseURL);
  callback.searchParams.set("auth", "password-reset");
  return callback.toString();
}

function headersBrowserOrigin(headers: Headers, fallback: string): string {
  const trusted = headers.get(TRUSTED_REQUEST_ORIGIN_HEADER);
  if (trusted === null) return fallback;
  const url = new URL(trusted);
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid trusted request origin");
  }
  return url.origin;
}

function requireBrowserOrigin(headers: Headers, browserOrigin: string): void {
  const suppliedOrigin = headers.get("origin") ?? headers.get("referer");
  if (suppliedOrigin === null || suppliedOrigin === "null") throw new Error("invalid origin");
  try {
    if (new URL(suppliedOrigin).origin === browserOrigin) return;
  } catch {
    // Invalid browser origins are rejected below.
  }
  throw new Error("invalid origin");
}

function rejectCrossOriginCookieMutation(
  request: Request,
  browserOrigin: string,
): Response | undefined {
  if (request.method !== "POST" || !request.headers.has("cookie")) return undefined;
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return authBoundaryError(
      "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
      "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
    );
  }
  const suppliedOrigin = request.headers.get("origin") ?? request.headers.get("referer");
  if (suppliedOrigin === null || suppliedOrigin === "null") {
    return authBoundaryError("Missing or null Origin", "MISSING_OR_NULL_ORIGIN");
  }
  try {
    if (new URL(suppliedOrigin).origin === browserOrigin) return undefined;
  } catch {
    // Invalid browser origins fail through the same public boundary as hostile origins.
  }
  return authBoundaryError("Invalid origin", "INVALID_ORIGIN");
}

function authBoundaryError(message: string, code: string): Response {
  return Response.json({ message, code }, { status: 403 });
}

function forwardSetCookies(source: Headers, target: Headers | undefined): void {
  if (target === undefined) return;
  for (const cookie of source.getSetCookie()) {
    target.append("set-cookie", cookie);
  }
}
