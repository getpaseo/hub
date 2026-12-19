import { createGitHubLifecycle } from "./lifecycle.js";
import type { AuthServer } from "../../auth/server.js";
import { createGitHubAuth, repositoryNamesForAccount, type GitHubAuth } from "../../auth/github.js";
import type { Database } from "../../db/types.js";
import { logger } from "../../logger.js";
import type { ProviderRegistration } from "../registration.js";
import {
  createGitHubReactionClient,
  createGitHubTriggerProvider,
  type GitHubReactionClient,
} from "../../triggers/github/provider.js";
import { organizationBillingUrl } from "../../triggers/failure-notice.js";
import {
  createDatabaseUnavailableWebhook,
  createWebhookSource,
  GITHUB_WEBHOOK_EVENT,
} from "../../triggers/github/webhook.js";
import type { InboundSink } from "../../inbound/index.js";
import { createGitHubConnectionClient, type GitHubConnectionClient } from "./client.js";
import { createGitHubConnection, githubConnectionStatus } from "./connection.js";
import { PushPayloadSchema } from "../../auth/github-events.js";
import { synchronizeGitHubDefaultBranch } from "../../configuration/github-sync.js";
import type { GitHubConfigurationProvider } from "../../configuration/github-sync.js";
import { createGitHubConfigurationProvider } from "./configuration.js";
import type { ConnectionResolutionContext } from "../../config/connections.js";
import type { ProjectConfigurationStore } from "../../configuration/store.js";
import { replyOutputTool } from "../../execution-capabilities/outputs.js";
import { createOctokitGitHubWorkflowApiClient } from "../../integrations/github/index.js";
import { createGitHubReplyExecutor, githubReplyAvailable } from "../../triggers/github/reply.js";

export interface GitHubRegistrationConfiguration {
  appId: string;
  appSlug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
  /** Absent when event triggers are not set up. Deliveries are then refused, not accepted blind. */
  webhookSecret?: string;
}

export interface CreateGitHubRegistrationOptions {
  database: Database | null;
  auth: AuthServer | null;
  applicationBaseUrl: string;
  publicBaseUrl?: string;
  configuration?: GitHubRegistrationConfiguration | null;
  /** Where verified webhook deliveries wait for Postgres. */
  inbound: InboundSink;
  appAuth?: GitHubAuth;
  connectionClient?: GitHubConnectionClient;
  reactionClient?: GitHubReactionClient;
  fetch?: typeof fetch;
  configurationProvider?: GitHubConfigurationProvider;
  configurationVersion?: number;
}

export function createGitHubRegistration(
  options: CreateGitHubRegistrationOptions,
): ProviderRegistration {
  const configuration = options.configuration ?? null;
  if (configuration === null || options.publicBaseUrl === undefined) {
    return emptyGitHubRegistration(options);
  }
  if (options.database === null) {
    return databaseUnavailableGitHubRegistration(configuration);
  }
  const database = options.database;
  let configurationForProject: ((projectId: string) => ProjectConfigurationStore) | undefined;

  const appAuth =
    options.appAuth ??
    createGitHubAuth({ appId: configuration.appId, privateKey: configuration.privateKey });
  const client =
    options.connectionClient ??
    createGitHubConnectionClient({
      publicBaseUrl: options.publicBaseUrl,
      appSlug: configuration.appSlug,
      clientId: configuration.clientId,
      clientSecret: configuration.clientSecret,
      appAuth,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  const githubConfiguration =
    options.configurationProvider ?? createGitHubConfigurationProvider(appAuth);
  const lifecycle = createGitHubLifecycle(database, client, githubConfiguration, {
    providerApplicationId: configuration.appId,
    configurationVersion: options.configurationVersion ?? 0,
  });
  const connection =
    options.auth === null
      ? githubConnectionStatus(true)
      : createGitHubConnection(
          {
            database,
            auth: options.auth,
            applicationBaseUrl: options.applicationBaseUrl,
            callbackOrigin: options.publicBaseUrl,
            configurationVersion: options.configurationVersion ?? 0,
            configuration,
          },
          { client, repositories: githubConfiguration },
        );
  const webhook = createWebhookSource(configuration.webhookSecret, {
    inbound: options.inbound,
    accept: (input) =>
      database.acceptGitHubEvent({
        ...input,
        providerApplicationId: configuration.appId,
        providerConfigurationVersion: options.configurationVersion ?? 0,
      }),
    applyLifecycle: (delivery) => lifecycle.accept(delivery),
    async synchronizePush(input) {
      const payload = PushPayloadSchema.safeParse(input.payload);
      if (!payload.success) return;
      const incomingConnection = await database.findGitHubConnection(input.installationId);
      if (incomingConnection === undefined) return;
      const targets = await database.listGitHubConfigurationTargets(
        incomingConnection.organizationId,
        incomingConnection.id,
        input.repositoryId,
      );
      await Promise.all(
        targets
          .filter((target) => payload.data.ref === `refs/heads/${target.defaultBranch}`)
          .map((target) =>
            synchronizeGitHubDefaultBranch({
              database,
              client: githubConfiguration,
              projectId: target.projectId,
              repositoryId: input.repositoryId,
              expectedCommitSha: payload.data.after,
              webhookDeliveryId: input.deliveryId,
              configurationForProject: (projectId) => {
                if (configurationForProject === undefined) {
                  throw new Error("GitHub configuration store is not initialized");
                }
                return configurationForProject(projectId);
              },
            }),
          ),
      );
    },
  });
  const reactions = options.reactionClient ?? createGitHubReactionClient(appAuth);
  const comments = {
    async createIssueComment(input: {
      installationId: number;
      owner: string;
      repo: string;
      issueNumber: number;
      body: string;
    }) {
      const octokit = await appAuth.createInstallationOctokit(input.installationId);
      await octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner: input.owner,
        repo: input.repo,
        issue_number: input.issueNumber,
        body: input.body,
      });
    },
  };
  logger.info("using webhook event source");
  return {
    configurationSnapshot: {
      version: options.configurationVersion ?? 0,
      callbackOrigin: options.publicBaseUrl,
    },
    connection,
    integration: {
      async resolve(projectId, connectionSlug, value, context?: ConnectionResolutionContext) {
        if (value !== "token") {
          throw new Error(`unsupported github integration value: ${value}`);
        }
        const project = await database.findProjectById(projectId);
        const selectedConnection =
          project === undefined
            ? undefined
            : (await database.organizationConnectionUsage(project.organizationId)).github.find(
                (candidate) =>
                  candidate.organizationId === project.organizationId &&
                  candidate.slug === connectionSlug,
              );
        if (selectedConnection === undefined || selectedConnection.status !== "active") {
          throw new Error(`github connection is unavailable: ${connectionSlug}`);
        }
        const token = await appAuth.mintInstallationToken(selectedConnection.installationId);
        await context?.registerToken?.({
          provider: "github",
          token: token.token,
          expiresAt: token.expiresAt,
        });
        return token.token;
      },
      githubAuthority: {
        async mint(input) {
          const project = await database.findProjectById(input.projectId);
          const selectedConnection =
            project === undefined
              ? undefined
              : (await database.organizationConnectionUsage(project.organizationId)).github.find(
                  (candidate) =>
                    candidate.organizationId === project.organizationId &&
                    candidate.slug === input.connectionSlug,
                );
          if (selectedConnection === undefined || selectedConnection.status !== "active") {
            throw new Error(`github connection is unavailable: ${input.connectionSlug}`);
          }
          repositoryNamesForAccount(input.repositories, selectedConnection.accountLogin);
          const token = await appAuth.mintInstallationAccessToken({
            installationId: selectedConnection.installationId,
            accountLogin: selectedConnection.accountLogin,
            repositories: input.repositories,
            permissions: input.permissions,
          });
          try {
            const bot = await appAuth.getAppBotIdentity(configuration.appSlug, token.token);
            return {
              token: token.token,
              expiresAt: token.expiresAt,
              botUserId: bot.id,
              botLogin: bot.login,
            };
          } catch (error) {
            await appAuth.revokeInstallationToken(token.token);
            throw error;
          }
        },
        revoke: (token) => appAuth.revokeInstallationToken(token),
      },
      githubWorkflowClient: createOctokitGitHubWorkflowApiClient({ appAuth }),
    },
    triggerProviders: [
      ({ configurationStoreForProject }) => {
        configurationForProject = configurationStoreForProject;
        return createGitHubTriggerProvider({
          configurationStoreForProject,
          reactions,
          comments,
          billingUrlForOrganization: (organizationId) =>
            organizationBillingUrl(database, options.publicBaseUrl!, organizationId),
        });
      },
    ],
    sources: [
      {
        async start(handler) {
          await webhook.start(handler);
          lifecycle.start();
        },
        async stop() {
          await webhook.stop();
          await lifecycle.stop();
        },
      },
    ],
    outputs: [
      {
        type: "github.reply",
        tool: replyOutputTool,
        available: githubReplyAvailable,
        execute: createGitHubReplyExecutor({ client: comments }),
      },
    ],
    requests: [{ name: "webhook", handle: (request) => webhook.handle(request) }],
    inbound: { [GITHUB_WEBHOOK_EVENT]: (event) => webhook.process(event) },
  };
}

function emptyGitHubRegistration(
  options: Pick<CreateGitHubRegistrationOptions, "database" | "auth" | "applicationBaseUrl">,
): ProviderRegistration {
  const { database, auth } = options;
  const connection =
    database === null || auth === null
      ? githubConnectionStatus(false)
      : createGitHubConnection(
          {
            database,
            auth,
            applicationBaseUrl: options.applicationBaseUrl,
            callbackOrigin: options.applicationBaseUrl,
            configurationVersion: 0,
            configuration: {
              appId: "unconfigured",
              appSlug: "unconfigured",
              clientId: "unconfigured",
              clientSecret: "unconfigured",
              privateKey: "unconfigured",
            },
          },
          undefined,
        );
  return {
    connection,
    triggerProviders: [],
    sources: [],
    outputs: [],
    requests: [],
  };
}

function databaseUnavailableGitHubRegistration(
  configuration: GitHubRegistrationConfiguration,
): ProviderRegistration {
  const webhook = createDatabaseUnavailableWebhook(configuration.webhookSecret);
  return {
    connection: githubConnectionStatus(true),
    triggerProviders: [],
    sources: [],
    outputs: [],
    requests: [{ name: "webhook", handle: (request) => webhook.handle(request) }],
  };
}
