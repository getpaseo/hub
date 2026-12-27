import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { Octokit } from "octokit";
import { createMemoryDatabase } from "../../db/memory.js";
import type { DurableProviderEvent } from "../../db/types.js";
import { createActiveProjectConfiguration } from "../../test-utils/project-configuration.js";
import { createDurableWorkflowHandler } from "../../workflows/engine.js";
import type { GitHubReactionClient } from "./provider.js";
import { createGitHubReactionClient, createGitHubTriggerProvider } from "./provider.js";
import type { NormalizedGitHubEvent } from "../../auth/github-events.js";
import type { GitHubAuth } from "../../auth/github.js";
import {
  notifyAgentExecutionCompleted,
  notifyAgentExecutionFailed,
  notifyDispatchAccepted,
  notifyMachineTerminated,
} from "../lifecycle.js";
import { isAcceptedTriggerProviderMatch } from "../index.js";
import { createUnlimitedEntitlementsService } from "../../entitlements/test-utils.js";

describe("GitHub Phase 1 trigger provider", () => {
  it("retries reaction cleanup before posting an execution-limit notice", async () => {
    const { project, revision, store } = await activeConfiguration();
    let deletions = 0;
    let comments = 0;
    class RecoveringReactions extends TestReactions {
      override async deleteReaction(input: Parameters<GitHubReactionClient["deleteReaction"]>[0]) {
        deletions += 1;
        if (deletions === 1) throw new Error("GitHub temporarily unavailable");
        await super.deleteReaction(input);
      }
    }
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => store,
      reactions: new RecoveringReactions(),
      billingUrlForOrganization: async () => "https://example.com/billing",
      comments: {
        createIssueComment: async () => {
          comments += 1;
        },
      },
    });
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const deliver = () =>
      provider.onAgentExecutionFailed!(
        match.triggerContext,
        match.outputContext,
        JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 50,
        }),
        { reactionId: 1 },
      );
    await assert.rejects(deliver, /GitHub temporarily unavailable/);
    assert.equal(comments, 0);
    assert.equal(await deliver(), null);
    assert.equal(comments, 1);
    assert.equal(deletions, 2);
  });

  it("comments with the monthly execution denial on the issue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-28T23:00:00Z"));
    try {
      const { project, revision, store } = await activeConfiguration();
      const reactions = new TestReactions();
      const comments: Array<{
        installationId: number;
        owner: string;
        repo: string;
        issueNumber: number;
        body: string;
      }> = [];
      const provider = createGitHubTriggerProvider({
        configurationStoreForProject: () => store,
        reactions,
        billingUrlForOrganization: async () => "https://hub.paseo.sh/o/acme/settings/billing",
        comments: {
          createIssueComment: async (input) => {
            comments.push(input);
          },
        },
      });
      const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
      if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
      const reactionState =
        (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
      await provider.onAgentExecutionFailed?.(
        match.triggerContext,
        match.outputContext,
        JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 236,
        }),
        reactionState,
      );
      assert.deepEqual(comments, [
        {
          installationId: 42,
          owner: "boudra",
          repo: "faro",
          issueNumber: 211,
          body: "This org has used its 50 free runs for September. Runs reset on October 1, or upgrade to Pro under Billing: https://hub.paseo.sh/o/acme/settings/billing",
        },
      ]);
      assert.deepEqual(
        reactions.created.map((call) => call.content),
        ["eyes"],
      );
      assert.deepEqual(
        reactions.deleted.map((call) => call.reactionId),
        [1],
      );
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps the issue conversation identity stable across comments", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const first = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    const next = (
      await provider.match(
        external(project.id, revision.id, createEvent({ body: "another @paseo request" })),
      )
    )[0];
    if (!isAcceptedTriggerProviderMatch(first) || !isAcceptedTriggerProviderMatch(next))
      throw new Error("expected accepted matches");
    assert.equal(first.conversation?.key, JSON.stringify(["github", 7, 211]));
    assert.equal(next.conversation?.key, first.conversation?.key);
  });

  it("normalizes typed inputs identically at the provider boundary", async () => {
    const { project, revision, store } = await activeConfiguration(inputConfiguration());
    const provider = createProvider(store, new TestReactions());

    const match = (
      await provider.match(
        external(
          project.id,
          revision.id,
          createEvent({ body: "@paseo repo=hub agent=opus investigate" }),
        ),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.invocation, {
      status: "accepted",
      prompt: "@paseo repo=hub agent=opus investigate",
      inputs: { repo: "hub", agent: "opus" },
    });
  });

  it("parses typed inputs after a matched contains marker in leading prose", async () => {
    const { project, revision, store } = await activeConfiguration(inputConfiguration());
    const provider = createProvider(store, new TestReactions());

    const match = (
      await provider.match(
        external(
          project.id,
          revision.id,
          createEvent({ body: "please @paseo repo=hub agent=opus investigate" }),
        ),
      )
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.deepEqual(match.invocation, {
      status: "accepted",
      prompt: "please @paseo repo=hub agent=opus investigate",
      inputs: { repo: "hub", agent: "opus" },
    });
  });

  it("preserves the complete comment when the marker is last", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const prompt = "Do the whole thing first @paseo";

    const match = (
      await provider.match(external(project.id, revision.id, createEvent({ body: prompt })))
    )[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.invocation.prompt, prompt);
  });

  it("matches a literal one-step prompt only after the security filters pass", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];

    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    assert.equal(match.configurationRevisionId, revision.id);
    assert.equal(reactions.created.length, 0);

    const wrongActor = await provider.match(
      external(project.id, revision.id, createEvent({ actor: "untrusted" })),
    );
    assert.equal(wrongActor, "trigger_filters_rejected");
  });

  it("admits a repository member and turns away an outside commenter on a members-only trigger", async () => {
    const configuration = githubConfiguration();
    const { project, revision, store } = await createActiveProjectConfiguration(
      createMemoryDatabase(),
      {
        ...configuration,
        triggers: configuration.triggers.map((trigger) =>
          Object.assign({}, trigger, {
            filters: {
              repo: "boudra/faro",
              contains: "@paseo",
              author_associations: ["OWNER", "MEMBER", "COLLABORATOR"] as const,
            },
          }),
        ),
      },
    );
    const provider = createProvider(store, new TestReactions());

    const member = await provider.match(
      external(project.id, revision.id, createEvent({ actor: "teammate", association: "MEMBER" })),
    );
    if (!isAcceptedTriggerProviderMatch(member[0])) throw new Error("expected accepted match");

    const outsider = await provider.match(
      external(project.id, revision.id, createEvent({ actor: "passerby", association: "NONE" })),
    );
    assert.equal(outsider, "trigger_filters_rejected");

    const unreported = await provider.match(
      external(project.id, revision.id, createEvent({ actor: "teammate" })),
    );
    assert.equal(unreported, "trigger_filters_rejected");
  });

  it("routes a semantic trigger from the legacy GitHub webhook source", async () => {
    const configuration = githubConfiguration();
    const trigger = configuration.triggers[0]!;
    configuration.triggers = [
      {
        ...trigger,
        on: "github.issue_created",
      },
    ];
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const event: NormalizedGitHubEvent = {
      ...createEvent(),
      type: "issues",
      payload: {
        action: "opened",
        issue: {
          number: 211,
          title: "smoke",
          body: "issue body @paseo",
          user: { login: "issue-author" },
        },
        sender: { login: "boudra" },
      },
    };

    const matches = await provider.match(external(project.id, revision.id, event));
    assert.equal(typeof matches === "string" ? 0 : matches.length, 1);
  });

  it.each([
    ["issues", "opened", "github.issue_created", 211],
    ["issues", "labeled", "github.issue_label_added", 211],
    ["pull_request", "opened", "github.pull_request_created", 312],
    ["pull_request", "ready_for_review", "github.pull_request_ready_for_review", 312],
    ["pull_request", "labeled", "github.pull_request_label_added", 312],
  ] as const)("derives an item reaction target for %s %s", async (type, action, source, number) => {
    const configuration = githubConfiguration();
    configuration.triggers[0] = { ...configuration.triggers[0]!, on: source };
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const matches = await provider.match(
      external(project.id, revision.id, createItemEvent(type, action, number)),
    );
    if (typeof matches === "string") throw new Error("expected item match");

    assert.deepEqual(matches[0]?.triggerContext.reactionSubject, {
      kind: "item",
      issueNumber: number,
    });
  });

  it("passes the ready event head and draft status into the reviewer context", async () => {
    const configuration = githubConfiguration();
    configuration.triggers[0] = {
      ...configuration.triggers[0]!,
      on: "github.pull_request_ready_for_review",
    };
    const { project, revision, store } = await activeConfiguration(configuration);
    const provider = createProvider(store, new TestReactions());
    const event = createItemEvent("pull_request", "ready_for_review", 312);
    event.payload["pull_request"] = {
      body: "Review @paseo",
      number: 312,
      draft: false,
      head: { sha: "event-head", ref: "topic" },
    };
    const matches = await provider.match(external(project.id, revision.id, event));
    if (typeof matches === "string") throw new Error("expected ready match");
    const context = await provider.materializeContext!({
      executionId: "ready-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111111",
      triggerContext: matches[0]!.triggerContext,
    });
    assert.deepEqual(Reflect.get(Reflect.get(context!, "github"), "pull_request"), {
      draft: false,
      head_sha: "event-head",
    });
  });

  it.each([
    ["completed", "+1"],
    ["failed", "-1"],
  ] as const)(
    "replaces an item acceptance reaction with %s terminal reaction",
    async (terminal, content) => {
      const configuration = githubConfiguration();
      configuration.triggers[0] = {
        ...configuration.triggers[0]!,
        on: "github.pull_request_created",
      };
      const { project, revision, store } = await activeConfiguration(configuration);
      const reactions = new TestReactions();
      const provider = createProvider(store, reactions);
      const matches = await provider.match(
        external(project.id, revision.id, createItemEvent("pull_request", "opened", 312)),
      );
      if (typeof matches === "string") throw new Error("expected pull request match");
      const match = matches[0]!;
      const reactionState =
        (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;

      if (terminal === "completed") {
        await provider.onAgentExecutionCompleted?.(
          match.triggerContext,
          match.outputContext,
          { status: "succeeded" },
          reactionState,
        );
      } else {
        await provider.onAgentExecutionFailed?.(
          match.triggerContext,
          match.outputContext,
          "boom",
          reactionState,
        );
      }

      assert.deepEqual(
        reactions.created.map((call) => call.content),
        ["eyes", content],
      );
      assert.deepEqual(reactions.deleted, [
        {
          installationId: 42,
          repo: "boudra/faro",
          subject: { kind: "item", issueNumber: 312 },
          reactionId: 1,
        },
      ]);
    },
  );

  it("uses the issue reactions endpoint for item create and delete", async () => {
    const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
    const octokit = new Octokit({
      request: {
        fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
          calls.push({
            url: requestUrl(url),
            method: init?.method ?? "GET",
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          return new Response(JSON.stringify({ id: 99 }), {
            headers: { "content-type": "application/json" },
          });
        },
      },
    });
    const auth = {
      createInstallationOctokit: async () => octokit,
    } satisfies Pick<GitHubAuth, "createInstallationOctokit">;
    const reactions = createGitHubReactionClient(auth);
    const subject = { kind: "item" as const, issueNumber: 312 };

    await reactions.createReaction({
      installationId: 42,
      repo: "owner/repository",
      subject,
      content: "eyes",
    });
    await reactions.deleteReaction({
      installationId: 42,
      repo: "owner/repository",
      subject,
      reactionId: 99,
    });

    assert.deepEqual(calls, [
      {
        url: "https://api.github.com/repos/owner/repository/issues/312/reactions",
        method: "POST",
        body: '{"content":"eyes"}',
      },
      {
        url: "https://api.github.com/repos/owner/repository/issues/312/reactions/99",
        method: "DELETE",
        body: undefined,
      },
    ]);
  });

  it("exposes safe issue and pull-request item context without the raw webhook", async () => {
    const { project, revision, store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());
    const issueMatch = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(issueMatch)) throw new Error("expected issue match");
    const issueContext = await provider.materializeContext?.({
      executionId: "github-issue-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111111",
      triggerContext: issueMatch.triggerContext,
    });
    assert.deepEqual(issueContext, {
      github: {
        delivery_id: "github-delivery-1",
        event_name: "issue_comment",
        pull_request: null,
        repository: { full_name: "boudra/faro" },
        received_at: "2026-05-19T00:00:00.000Z",
        item: {
          type: "issue",
          number: 211,
          title: "smoke",
          body: "issue body",
          url: "https://github.com/boudra/faro/issues/211",
          author: { login: "issue-author" },
        },
      },
    });
    assert.equal(JSON.stringify(issueContext).includes("installation"), false);
    assert.equal(JSON.stringify(issueContext).includes("comment-credential"), false);

    const prMatch = (
      await provider.match(external(project.id, revision.id, createEvent({ pullRequest: true })))
    )[0];
    if (!isAcceptedTriggerProviderMatch(prMatch)) throw new Error("expected pull request match");
    const prContext = await provider.materializeContext?.({
      executionId: "github-pr-context",
      organizationId: "org_1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111112",
      triggerContext: prMatch.triggerContext,
    });
    assert.equal(
      Reflect.get(Reflect.get(Reflect.get(prContext!, "github"), "item"), "type"),
      "pull_request",
    );
  });

  it("does not materialize a GitHub credential for a GitHub trigger", async () => {
    const { store } = await activeConfiguration();
    const provider = createProvider(store, new TestReactions());

    assert.equal("materializeLaunch" in provider, false);
  });

  it("preserves lifecycle reactions and reply-capability configuration", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const reactionState =
      (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
    await provider.onAgentExecutionCompleted?.(
      match.triggerContext,
      match.outputContext,
      { status: "succeeded" },
      reactionState,
    );
    assert.deepEqual(
      reactions.created.map((call) => call.content),
      ["eyes", "+1"],
    );
  });

  it("replaces GitHub in-progress reactions on terminal failure at the event target", async () => {
    const { project, revision, store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createProvider(store, reactions);
    const match = (await provider.match(external(project.id, revision.id, createEvent())))[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    const reactionState =
      (await provider.onDispatchAccepted?.(match.triggerContext, match.outputContext)) ?? null;
    await provider.onAgentExecutionFailed?.(
      match.triggerContext,
      match.outputContext,
      "boom",
      reactionState,
    );

    assert.deepEqual(
      reactions.created.map((call) => call.content),
      ["eyes", "-1"],
    );
    assert.deepEqual(
      reactions.deleted.map((call) => call.reactionId),
      [1],
    );
    assert.deepEqual(reactions.deleted[0], {
      installationId: 42,
      repo: "boudra/faro",
      subject: { kind: "issue_comment", commentId: 123 },
      reactionId: 1,
    });
  });

  it("no-ops cleanly on legacy GitHub trigger contexts lacking target, reactionSubject, or event.github", async () => {
    const { store } = await activeConfiguration();
    const reactions = new TestReactions();
    const provider = createGitHubTriggerProvider({
      configurationStoreForProject: () => store,
      reactions,
      comments: {
        createIssueComment: async () => {
          throw new Error("should not comment without a valid GitHub target");
        },
      },
    });
    const legacyContext = {
      provider: "github",
      deliveryId: "legacy-delivery",
      connectionId: null,
      resourceId: null,
      event: createEvent(),
    };

    assert.equal(
      await notifyDispatchAccepted({
        provider,
        triggerContext: legacyContext,
        outputContext: undefined,
      }),
      null,
    );
    assert.equal(
      await notifyAgentExecutionCompleted({
        provider,
        triggerContext: legacyContext,
        outputContext: undefined,
        result: { status: "succeeded" },
      }),
      null,
    );
    assert.equal(
      await notifyAgentExecutionFailed({
        provider,
        triggerContext: legacyContext,
        outputContext: undefined,
        reason: "agent_failed",
      }),
      null,
    );
    assert.equal(
      await notifyAgentExecutionFailed({
        provider,
        triggerContext: legacyContext,
        outputContext: undefined,
        reason: JSON.stringify({
          error: "entitlement_denied",
          entitlement: "executions.monthly",
          kind: "meter",
          limit: 50,
          current: 50,
        }),
      }),
      null,
    );
    assert.equal(
      await notifyMachineTerminated({
        provider,
        triggerContext: legacyContext,
        reason: "launch_failed",
      }),
      null,
    );
    assert.deepEqual(reactions.created, []);
    assert.deepEqual(reactions.deleted, []);
  });

  it.each([false, true])(
    "deduplicates durable GitHub dispatch (ready transition=%s)",
    async (ready) => {
      const database = createMemoryDatabase();
      const configuration = githubConfiguration();
      configuration.triggers[0] = {
        ...configuration.triggers[0]!,
        on: "github.pull_request_ready_for_review",
      };
      const { project, revision, store } = ready
        ? await createActiveProjectConfiguration(database, configuration)
        : await activeFanoutConfiguration(database);
      const event = ready
        ? createItemEvent("pull_request", "ready_for_review", 312)
        : createEvent();
      const provider = createProvider(store, new TestReactions());
      const matches = await provider.match(external(project.id, revision.id, event));
      if (typeof matches === "string") throw new Error("expected matches");
      assert.deepEqual(
        matches.map((match) => match.triggerName),
        ready ? ["github-mention"] : ["github-mention", "github-mention-secondary"],
      );

      let dispatches = 0;
      const { handler, engine } = createDurableWorkflowHandler({
        database,
        entitlements: createUnlimitedEntitlementsService(),
        providers: [provider],
        dispatchLaunchMachineIntent: async (intent) => {
          dispatches += 1;
          if (intent.workflowStepRunId === undefined) throw new Error("workflow step is required");
          const execution = await database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId,
          );
          if (execution === undefined) throw new Error("workflow execution was not persisted");
          return {
            execution,
          };
        },
      });
      const trigger = {
        providerEventReceiptId: "github-fanout-trigger",
        organizationId: "org_1",
        projectId: project.id,
        configurationRevisionId: revision.id,
        source: ready ? "github.pull_request" : "github.issue_comment",
        deliveryId: "github-fanout-delivery",
        receivedAt: new Date(),
        payload: event,
        connectionId: null,
        resourceId: null,
      } satisfies DurableProviderEvent;

      await handler(trigger);
      await handler(trigger);
      await engine.processAvailable();

      const runs = await database.findTriggerRunsByProviderEventReceiptId(
        trigger.providerEventReceiptId,
      );
      assert.equal(runs.length, ready ? 1 : 2);
      assert.equal(dispatches, ready ? 1 : 2);
      assert.equal(
        new Set(
          await Promise.all(
            runs.map(async (run) => {
              const step = await database.findWorkflowStepRunByTriggerRun(run.id);
              assert.ok(step);
              const execution = await database.findAgentExecutionByWorkflowStepRunId(step.id);
              assert.ok(execution);
              return execution.id;
            }),
          ),
        ).size,
        ready ? 1 : 2,
      );
    },
  );
});

function createProvider(
  store: Awaited<ReturnType<typeof activeConfiguration>>["store"],
  reactions: TestReactions,
) {
  return createGitHubTriggerProvider({
    configurationStoreForProject: () => store,
    reactions,
  });
}

async function activeConfiguration(rawConfiguration = githubConfiguration()) {
  return createActiveProjectConfiguration(createMemoryDatabase(), rawConfiguration);
}

function inputConfiguration() {
  const base = githubConfiguration();
  const trigger = base.triggers[0]!;
  return {
    ...base,
    triggers: [
      {
        ...trigger,
        inputs: {
          repo: { type: "string", choices: ["paseo", "hub"] },
          agent: { type: "string", default: "codex", choices: ["codex", "opus"] },
        },
        filters: { ...trigger.filters, inputs: { repo: "hub" } },
        steps: [
          {
            ...trigger.steps[0]!,
            agent: { provider: "codex", mode: "bypassPermissions" },
            prompt: [{ text: "Request: ${{ paseo.prompt }}" }],
          },
        ],
      },
    ],
  };
}

async function activeFanoutConfiguration(database: ReturnType<typeof createMemoryDatabase>) {
  const configuration = githubConfiguration();
  const first = configuration.triggers[0]!;
  configuration.triggers.push({
    ...first,
    name: "github-mention-secondary",
    steps: [{ ...first.steps[0]!, id: "github-step-secondary" }],
  });
  return createActiveProjectConfiguration(database, configuration);
}

function githubConfiguration() {
  return {
    environments: [
      {
        name: "github-runner",
        kind: "daemon",
        daemon: "mob-hetzner",
        cwd: "/repo",
      },
    ],
    triggers: [
      {
        name: "github-mention",
        on: "github.issue_comment",
        max_runtime: "2h",
        filters: { repo: "boudra/faro", contains: "@paseo", from_users: ["boudra"] },
        steps: [
          {
            id: "github-step",
            environment: "github-runner",
            max_runtime: "1h",
            idle_timeout: "5m",
            agent: { provider: "claude/opus", mode: "bypassPermissions" },
            prompt: [{ text: "Handle the GitHub issue comment." }],
            allow_outputs: [{ type: "github.reply" }],
            auto_archive: true,
          },
        ],
      },
    ],
  };
}

function external(
  projectId: string,
  configurationRevisionId: string,
  payload: NormalizedGitHubEvent,
) {
  return {
    providerEventReceiptId: "11111111-1111-4111-8111-111111111119",
    organizationId: "org_1",
    projectId,
    configurationRevisionId,
    source: `github.${payload.type}`,
    deliveryId: payload.id,
    receivedAt: new Date(),
    payload,
  };
}

function createEvent(
  overrides: { actor?: string; association?: string; body?: string; pullRequest?: boolean } = {},
): NormalizedGitHubEvent {
  const actor = overrides.actor ?? "boudra";
  return {
    id: "github-delivery-1",
    type: "issue_comment",
    repo: "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    payload: {
      issue: {
        number: 211,
        title: "smoke",
        body: "issue body",
        html_url: "https://github.com/boudra/faro/issues/211",
        user: { login: "issue-author" },
        ...(overrides.pullRequest === true ? { pull_request: {} } : {}),
      },
      comment: {
        id: 123,
        body: overrides.body ?? "hello @paseo",
        html_url: "https://github.com/boudra/faro/issues/211#issuecomment-123",
        user: { login: actor },
        ...(overrides.association === undefined
          ? {}
          : { author_association: overrides.association }),
        credential: "comment-credential",
      },
      sender: { login: actor },
    },
    createdAt: "2026-05-19T00:00:00.000Z",
  };
}

function createItemEvent(
  type: "issues" | "pull_request",
  action: "opened" | "labeled" | "ready_for_review",
  number: number,
): NormalizedGitHubEvent {
  return {
    id: `github-${type}-${action}`,
    type,
    repo: "boudra/faro",
    repositoryId: 7,
    installationId: 42,
    payload:
      type === "issues"
        ? {
            action,
            issue: { number, title: "smoke", body: "issue body @paseo", user: { login: "boudra" } },
            sender: { login: "boudra" },
          }
        : {
            action,
            pull_request: {
              number,
              title: "smoke",
              body: "pull request body @paseo",
              user: { login: "boudra" },
            },
            sender: { login: "boudra" },
          },
    createdAt: "2026-05-19T00:00:00.000Z",
  };
}

function requestUrl(url: RequestInfo | URL): string {
  if (typeof url === "string") return url;
  if (url instanceof URL) return url.href;
  return url.url;
}

class TestReactions implements GitHubReactionClient {
  readonly created: Array<{ content: string }> = [];
  readonly deleted: Array<Parameters<GitHubReactionClient["deleteReaction"]>[0]> = [];

  async createReaction(input: Parameters<GitHubReactionClient["createReaction"]>[0]) {
    this.created.push({ content: input.content });
    return { id: this.created.length };
  }

  async deleteReaction(input: Parameters<GitHubReactionClient["deleteReaction"]>[0]) {
    this.deleted.push(input);
  }
}
