import type { IntegrationToolHandlers } from "./integration-tools/index.js";
import { createHubApplication } from "./app.js";
import type { AuthServer } from "./auth/server.js";
import type { BillingRuntime } from "./billing/index.js";
import type { ConnectionResolver } from "./config/connections.js";
import type { Database } from "./db/types.js";
import { resolveRouteTenant } from "./projects/access.js";
import { capabilitiesFor } from "./auth/organization-policy.js";
import type { DaemonConnections } from "./daemons/index.js";
import type { EntitlementsService } from "./entitlements/service.js";
import { OperatorConsole } from "./operator/console.js";
import { UsageDashboard } from "./usage/dashboard.js";
import { OrganizationResources } from "./organizations/resources.js";
import { OutputExecutorRegistry } from "./execution-capabilities/outputs.js";
import type {
  ProviderIntegrationRegistration,
  ProviderRegistration,
} from "./providers/registration.js";
import { createGitHubWorkflowIntegration } from "./integrations/github/index.js";
import { createExecutionAuthority } from "./execution-authority/index.js";
import type { ExecutionAuthority } from "./execution-authority/index.js";
import {
  BillingForbiddenError,
  type ApplicationRuntime,
  type BillingCheckoutInput,
  type BillingOverviewView,
} from "./server/runtime.js";
import { ProjectDashboard } from "./projects/dashboard.js";
import { CompositionResources } from "./composition-resources.js";
import { TriggerDashboard } from "./triggers/dashboard.js";
import type { ProviderApplications } from "./provider-applications/index.js";
import { DaemonCatalog } from "./daemons/catalog.js";
import { ActivityDashboard } from "./activity/index.js";
import { HomeDashboard } from "./home/dashboard.js";
import type { ProviderConnectionRegistration } from "./providers/registration.js";
import type { InboundProcessors, InboundQueue } from "./inbound/index.js";

/**
 * How long shutdown keeps processing queued inbound events. Fly's `kill_timeout` must cover this
 * plus the 5-second HTTP drain in `src/http/hub-server.ts`.
 */
const INBOUND_DRAIN_DEADLINE_MS = 20_000;

export interface ApplicationCompositionOptions {
  database: Database | null;
  auth: AuthServer | null;
  /** The composition root's single EntitlementsService; present whenever a database is. */
  entitlements: EntitlementsService | null;
  /** HOSTED only. Present when `readBillingConfig()` finds `STRIPE_SECRET_KEY`; null self-hosted. */
  billing: BillingRuntime | null;
  registrations?: readonly ProviderRegistration[];
  /** Holds verified provider deliveries until their registration's processor accepts them. */
  inbound: InboundQueue;
  providerApplications?: ProviderApplications;
  publicBaseUrl?: string;
  completionTokenSecret?: string;
  testTriggerRoutes?: boolean;
  enableTestWorkflowIntegration?: boolean;
  daemonConnections?: DaemonConnections;
  close(): Promise<void>;
}

export async function createApplicationRuntime(
  options: ApplicationCompositionOptions,
): Promise<ApplicationRuntime> {
  const resources = new CompositionResources();
  resources.own(() => options.close());
  try {
    return await createOwnedApplicationRuntime(options, resources);
  } catch (error) {
    await resources.close();
    throw error;
  }
}

function inboundProcessors(registrations: readonly ProviderRegistration[]): InboundProcessors {
  const processors: Record<string, InboundProcessors[string]> = {};
  for (const registration of registrations) {
    for (const [kind, processor] of Object.entries(registration.inbound ?? {})) {
      if (Object.hasOwn(processors, kind)) {
        throw new Error(`inbound processors must have unique event kinds: ${kind}`);
      }
      processors[kind] = processor;
    }
  }
  return processors;
}

async function createOwnedApplicationRuntime(
  options: ApplicationCompositionOptions,
  ownership: CompositionResources,
): Promise<ApplicationRuntime> {
  const registrations = options.registrations ?? [];
  const connections = new Map(
    registrations.map((registration) => [registration.connection.name, registration.connection]),
  );
  if (connections.size !== registrations.length) {
    throw new Error("provider connection registrations must have unique names");
  }
  const integrations = new Map<string, ProviderIntegrationRegistration>();
  for (const registration of registrations) {
    if (registration.integration !== undefined) {
      integrations.set(registration.connection.name, registration.integration);
    }
  }
  const connectionsForProject = createConnectionsForProject(options.database, integrations);
  const executionAuthority = createRuntimeExecutionAuthority(
    options.database,
    connectionsForProject,
    integrations,
  );
  const workflowIntegrations = createWorkflowIntegrations(integrations);
  const integrationTools: IntegrationToolHandlers = {};
  const outputRegistry = new OutputExecutorRegistry();
  for (const registration of registrations) {
    for (const output of registration.outputs) outputRegistry.register(output);
    Object.assign(integrationTools, registration.integrationTools);
  }

  const application = createHubApplication({
    database: options.database,
    entitlements: options.entitlements,
    providerFactories: registrations.flatMap((registration) => registration.triggerProviders),
    ...(executionAuthority === undefined ? {} : { executionAuthority }),
    workflowIntegrations,
    enableTestWorkflowIntegration: Boolean(options.enableTestWorkflowIntegration),
    attachmentResolvers: Object.fromEntries(
      registrations.flatMap((registration) =>
        registration.attachment === undefined
          ? []
          : [[registration.attachment.provider, registration.attachment.resolve] as const],
      ),
    ),
    connectionsForProject,
    ...(options.auth === null ? {} : { browserOrganizationAccess: options.auth }),
    publicApi:
      options.auth?.publicCredentials === undefined
        ? { status: "unavailable" }
        : { status: "enabled", authenticator: options.auth.publicCredentials },
    ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
    ...(options.completionTokenSecret === undefined
      ? {}
      : { completionTokenSecret: options.completionTokenSecret }),
    outputRegistry,
    integrationTools,
    ...(options.daemonConnections === undefined
      ? {}
      : { daemonConnections: options.daemonConnections }),
  });
  ownership.own(() => application.hub.stop());
  await application.hub.start(registrations.flatMap((registration) => registration.sources));
  options.inbound.start(inboundProcessors(registrations));
  // Closed before the hub: queued events still need the sources' handlers and the database.
  ownership.own(async () => {
    await options.inbound.stop({ deadlineMs: INBOUND_DRAIN_DEADLINE_MS });
  });

  const resources = options.database === null ? null : new OrganizationResources(options.database);
  const requests = new Map<string, (incoming: Request) => Promise<Response>>();
  for (const request of registrations.flatMap((registration) => registration.requests)) {
    if (requests.has(request.name)) {
      throw new Error(`provider request registrations must have unique names: ${request.name}`);
    }
    requests.set(request.name, (incoming) => request.handle(incoming));
  }
  return {
    hub: application.hub,
    operations: application.operations,
    publicApi: application.publicApi,
    resources,
    billing: options.billing,
    providerApplications: providerApplicationsFor(options),
    projectDashboard:
      options.database === null || options.auth === null
        ? null
        : new ProjectDashboard(options.database, options.auth),
    triggerDashboard: triggerDashboardFor(options, application.hub),
    daemonCatalog: daemonCatalogFor(options, application.hub),
    homeDashboard: homeDashboardFor(options, connections),
    activityDashboard: activityDashboardFor(options),
    ...entitlementSurfaces(options),
    testTriggerRoutes: options.testTriggerRoutes ?? false,
    auth: (request) => {
      if (options.database === null) {
        return Promise.resolve(Response.json({ error: "database_unavailable" }, { status: 503 }));
      }
      return options.auth === null
        ? Promise.resolve(Response.json({ error: "auth_unavailable" }, { status: 503 }))
        : options.auth.handle(request);
    },
    browserAccount: (request) => {
      if (options.database === null || options.auth?.browserAccount === undefined) {
        return Promise.resolve(Response.json({ error: "auth_unavailable" }, { status: 503 }));
      }
      return options.auth.browserAccount(request);
    },
    signInEmail(data, headers) {
      if (options.database === null || options.auth?.signInEmail === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signInEmail(data, headers);
    },
    signUpEmail(data, headers, invitationId) {
      if (options.database === null || options.auth?.signUpEmail === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signUpEmail(data, headers, invitationId);
    },
    sendVerificationEmail(email, headers, invitationId) {
      if (options.database === null || options.auth?.sendVerificationEmail === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.sendVerificationEmail(email, headers, invitationId);
    },
    requestPasswordReset(email, headers) {
      if (options.database === null || options.auth?.requestPasswordReset === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.requestPasswordReset(email, headers);
    },
    resetPassword(data, headers) {
      if (options.database === null || options.auth?.resetPassword === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.resetPassword(data, headers);
    },
    claimInstance(operator, headers) {
      if (options.database === null || options.auth?.claimInstance === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.claimInstance(operator, headers);
    },
    completeAppOnboarding(request) {
      if (options.database === null || options.auth?.completeAppOnboarding === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.completeAppOnboarding(request);
    },
    signOut(headers) {
      if (options.database === null || options.auth?.signOut === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.signOut(headers);
    },
    changePassword(data, headers) {
      if (options.database === null || options.auth?.changePassword === undefined) {
        return Promise.reject(new Error("auth unavailable"));
      }
      return options.auth.changePassword(data, headers);
    },
    organizationResources(request) {
      if (resources === null || options.auth === null) {
        return Promise.reject(new Error("organization resources are unavailable"));
      }
      return options.auth.resources(request, resources);
    },
    connectionStatus: async (request) => {
      if (options.database === null || options.auth === null) {
        return Response.json({ error: "database_unavailable" }, { status: 503 });
      }
      const url = new URL(request.url);
      const organizationSlug = url.searchParams.get("organizationSlug");
      if (organizationSlug === null) {
        return Response.json({ error: "organization_required" }, { status: 400 });
      }
      const { tenant } = await resolveRouteTenant(options.auth, options.database, request, {
        organizationSlug,
      });
      const bindings = await options.database.organizationConnectionUsage(tenant.organization.id);
      const statuses = Object.fromEntries(
        [...connections.values()].map((connection) => [
          connection.name,
          connection.status(bindings),
        ]),
      );
      return Response.json({
        canManage: tenant.membership.role !== "member",
        ...statuses,
      });
    },
    connectionAction: (request, provider, action) => {
      if (options.database === null || options.auth === null) {
        return Promise.resolve(Response.json({ error: "database_unavailable" }, { status: 503 }));
      }
      return (
        connections.get(provider)?.actions[action]?.(request) ??
        Promise.resolve(Response.json({ error: "provider_not_configured" }, { status: 409 }))
      );
    },
    webhook: (request) =>
      requests.get("webhook")?.(request) ??
      Promise.resolve(new Response("Not Found", { status: 404 })),
    billingWebhook: (request) =>
      options.billing === null
        ? Promise.resolve(new Response("Not Found", { status: 404 }))
        : options.billing.handleWebhook(request),
    billingPlans: async () => {
      // Unconfigured means self-hosted: the billing routes are not registered, so the public
      // catalog endpoint does not exist rather than serving an empty list. Null tells the route
      // to answer 404 — see the plan's "no config means billing routes are never registered".
      if (options.billing === null || options.database === null) return null;
      return options.billing.publicCatalog();
    },
    billingConfigured: () => options.billing !== null,
    billingOverview: async (request, organizationSlug): Promise<BillingOverviewView> => {
      const { billing, database } = requireBilling(options);
      const { tenant } = await resolveRouteTenant(requireAuth(options), database, request, {
        organizationSlug,
      });
      const [subscription, plans] = await Promise.all([
        billing.subscriptionSnapshot(tenant.organization.id),
        billing.publicCatalog(),
      ]);
      return {
        organization: {
          name: tenant.organization.name,
          slug: tenant.organization.slug ?? organizationSlug,
        },
        canManage: capabilitiesFor(tenant.membership.role).manageResources,
        subscription,
        plans,
      };
    },
    billingCheckout: async (request, input: BillingCheckoutInput) => {
      const { billing, database } = requireBilling(options);
      const { account, tenant } = await resolveRouteTenant(
        requireAuth(options),
        database,
        request,
        {
          organizationSlug: input.organizationSlug,
        },
      );
      if (!capabilitiesFor(tenant.membership.role).manageResources) {
        throw new BillingForbiddenError();
      }
      const billingUrl = billingReturnUrl(
        options,
        request,
        tenant.organization.slug,
        input.organizationSlug,
      );
      return billing.createCheckout({
        organizationId: tenant.organization.id,
        planSlug: input.planSlug,
        interval: input.interval,
        successUrl: billingUrl,
        cancelUrl: billingUrl,
        accountEmail: account.account.email,
        accountName: account.account.name,
      });
    },
    billingPortal: async (request, organizationSlug) => {
      const { billing, database } = requireBilling(options);
      const { tenant } = await resolveRouteTenant(requireAuth(options), database, request, {
        organizationSlug,
      });
      if (!capabilitiesFor(tenant.membership.role).manageResources) {
        throw new BillingForbiddenError();
      }
      const returnUrl = billingReturnUrl(
        options,
        request,
        tenant.organization.slug,
        organizationSlug,
      );
      const portal = await billing.createPortal({
        organizationId: tenant.organization.id,
        returnUrl,
      });
      return { url: portal?.url ?? null };
    },
    providerRequest: (name, request) =>
      requests.get(name)?.(request) ?? Promise.resolve(new Response("Not Found", { status: 404 })),
    health: () => ({ ok: true, inbound: options.inbound.stats() }),
    stop: () => ownership.close(),
  };
}

function triggerDashboardFor(
  options: ApplicationCompositionOptions,
  hub: import("./app.js").HubRuntime,
): TriggerDashboard | null {
  return options.database === null || options.auth === null || hub.agentValidator === null
    ? null
    : new TriggerDashboard(
        options.database,
        options.auth,
        hub.agentValidator,
        options.publicBaseUrl,
        { enabledIntegrations: hub.enabledIntegrations },
      );
}

function activityDashboardFor(options: ApplicationCompositionOptions): ActivityDashboard | null {
  if (options.database === null || options.auth === null) return null;
  return new ActivityDashboard(options.database, options.auth);
}

function homeDashboardFor(
  options: ApplicationCompositionOptions,
  connections: ReadonlyMap<string, ProviderConnectionRegistration>,
): HomeDashboard | null {
  if (options.database === null || options.auth === null) return null;
  // The same registrations `connectionStatus` answers from: a provider whose status is anything
  // but "not configured" has an app behind it.
  return new HomeDashboard(options.database, options.auth, (bindings) =>
    [...connections.values()].some((connection) => isConfigured(connection.status(bindings))),
  );
}

function isConfigured(status: unknown): boolean {
  return (
    typeof status === "object" &&
    status !== null &&
    Reflect.get(status, "status") !== "notConfigured"
  );
}

function daemonCatalogFor(
  options: ApplicationCompositionOptions,
  hub: import("./app.js").HubRuntime,
): DaemonCatalog | null {
  if (options.database === null || options.auth === null) return null;
  return new DaemonCatalog(options.database, options.auth, (daemonId) =>
    hub.connectionForDaemon(daemonId),
  );
}

function providerApplicationsFor(
  options: ApplicationCompositionOptions,
): ProviderApplications | null {
  return options.providerApplications ?? null;
}

function createConnectionsForProject(
  database: Database | null,
  integrations: ReadonlyMap<string, ProviderIntegrationRegistration>,
): (projectId: string) => ConnectionResolver {
  return (projectId) => async (connectionSlug, value, context) => {
    if (database === null) throw new Error("connection inventory unavailable");
    const project = await database.findProjectById(projectId);
    if (project === undefined) throw new Error("execution project unavailable");
    const usage = await database.organizationConnectionUsage(project.organizationId);
    const candidates = [
      ...usage.github.map((connection) => ({ provider: "github" as const, connection })),
      ...usage.discord.map((connection) => ({ provider: "discord" as const, connection })),
      ...usage.slack.map((connection) => ({ provider: "slack" as const, connection })),
    ].filter(
      ({ connection }) =>
        connection.organizationId === project.organizationId && connection.slug === connectionSlug,
    );
    if (candidates.length === 0) {
      throw new Error(`connection slug is unavailable: ${connectionSlug}`);
    }
    if (candidates.length !== 1) {
      throw new Error(`connection slug is ambiguous: ${connectionSlug}`);
    }
    const integration = integrations.get(candidates[0]!.provider);
    if (integration === undefined) {
      throw new Error(`connection capability is unavailable: ${connectionSlug}`);
    }
    return integration.resolve(projectId, connectionSlug, value, context);
  };
}

function createWorkflowIntegrations(
  integrations: ReadonlyMap<string, ProviderIntegrationRegistration>,
) {
  const githubWorkflowClient = [...integrations.values()].find(
    (integration) => integration.githubWorkflowClient !== undefined,
  )?.githubWorkflowClient;
  return githubWorkflowClient === undefined
    ? []
    : [createGitHubWorkflowIntegration({ client: githubWorkflowClient })];
}

function createRuntimeExecutionAuthority(
  database: Database | null,
  connectionsForProject: (projectId: string) => ConnectionResolver,
  integrations: ReadonlyMap<string, ProviderIntegrationRegistration>,
): ExecutionAuthority | undefined {
  if (database === null) return undefined;
  const githubAuthority = [...integrations.values()].find(
    (integration) => integration.githubAuthority !== undefined,
  )?.githubAuthority;
  return createExecutionAuthority({
    database,
    connectionsForProject,
    ...(githubAuthority === undefined ? {} : { githubAuthority }),
    isExecutionActive: async (executionId) => {
      const execution = await database.findAgentExecutionById(executionId);
      return execution?.status === "spawning" || execution?.status === "running";
    },
  });
}

/**
 * Billing operations are only reachable through the dashboard billing route, which the
 * `billingConfigured()` guard keeps off self-hosted instances. A null here is therefore a
 * routing bug, not a user-facing state — hence a thrown error rather than a returned outcome.
 */
function requireBilling(options: ApplicationCompositionOptions): {
  billing: BillingRuntime;
  database: Database;
} {
  if (options.billing === null || options.database === null) {
    throw new Error("billing is not configured");
  }
  return { billing: options.billing, database: options.database };
}

function requireAuth(options: ApplicationCompositionOptions): AuthServer {
  if (options.auth === null) throw new Error("browser auth is not configured");
  return options.auth;
}

/**
 * The two org/instance entitlement surfaces, present together whenever a database, browser auth,
 * and the core entitlements service all exist. Neither requires billing — Usage renders on
 * self-hosted and hosted alike, and the operator console is gated by its own server-side flag,
 * not by Stripe. When billing is mounted the operator console also shows each organization's
 * plan and Stripe customer.
 */
function entitlementSurfaces(options: ApplicationCompositionOptions): {
  usageDashboard: UsageDashboard | null;
  operatorConsole: OperatorConsole | null;
} {
  const { database, auth, entitlements } = options;
  if (database === null || auth === null || entitlements === null) {
    return { usageDashboard: null, operatorConsole: null };
  }
  return {
    usageDashboard: new UsageDashboard(database, auth, entitlements),
    operatorConsole: new OperatorConsole(database, auth, entitlements, options.billing),
  };
}

/** The dashboard billing page — where Stripe returns the user after checkout or the portal. */
function billingReturnUrl(
  options: ApplicationCompositionOptions,
  request: Request,
  organizationSlug: string | undefined,
  fallbackSlug: string,
): string {
  const base = options.publicBaseUrl ?? new URL(request.url).origin;
  return new URL(`/o/${organizationSlug ?? fallbackSlug}/settings/billing`, base).toString();
}
