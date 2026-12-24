import assert from "node:assert/strict";
import { describe, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { deriveAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import { createDaemonModule, type DaemonConnection } from "../daemons/index.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import { OutputExecutorRegistry } from "../execution-capabilities/outputs.js";
import { createExecutionCapabilityServer } from "../execution-capabilities/server.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { readMcpMessage } from "../test-utils/mcp-response.js";
import {
  addOrganization,
  connectGitHub,
  createWorkflowV2Fixture,
  type WorkflowV2Fixture,
} from "../test-utils/workflow-v2-fixture.js";

const COMPLETION_SECRET = "step-outcomes-completion-secret";

const ToolCallSchema = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })),
  }),
});

/**
 * A saved `version: 2` workflow with one manual run started. Everything between the agent's
 * finish call and the next launch is real: MCP server, daemon lifecycle, stores and engine.
 */
async function startRun(yaml: string) {
  const fx = await createWorkflowV2Fixture();
  onTestFinished(() => fx.close());
  const { trigger } = await fx.triggerStore.save({ yaml, userId: fx.userId });
  let agents = 0;
  const prompts: string[] = [];
  const connection: DaemonConnection = {
    agents: {
      create: async () => {
        agents += 1;
        return { id: `agent-${agents}`, workspaceId: `ws-${agents}`, status: "running" };
      },
      get: async (agentId) => ({ id: agentId, workspaceId: "ws-1", status: "running" }),
      send: async (_agentId, _messageId, text) => {
        prompts.push(text);
      },
      restore: async () => true,
      control: async () => {},
      watch: async () => () => {},
    },
    getProviderSnapshot: async () => ({
      requestId: "req-1",
      entries: [],
      generatedAt: new Date().toISOString(),
    }),
    refreshProviderSnapshot: async () => {},
    listProjects: async () => [],
    validateAgentConfiguration: async () => ({ valid: true }),
  };
  const executionAuthority: ExecutionAuthority = {
    leaseGitHubToken: () => Promise.reject(new Error("unused")),
    revokeLease: async () => {},
    materialize: async () => ({ env: {} }),
    canResume: async () => true,
    onExecutionTerminal: async () => {},
    recover: async () => {},
    resourceCounts: () => ({ executionStates: 0, leases: 0, pendingMaterializations: 0 }),
    stop: async () => {},
  };
  const daemons = createDaemonModule({
    database: fx.database,
    connectionForDaemon: () => connection,
    executionAuthority,
    publicBaseUrl: "https://hub.test",
    completionTokenSecret: COMPLETION_SECRET,
    providers: [],
  });
  onTestFinished(() => daemons.lifecycle.stop());
  const launches: Promise<unknown>[] = [];
  const { handler, v2Engine } = createDispatcherWithEngine({
    database: fx.database,
    entitlements: fx.entitlements,
    executionAuthority,
    dispatchableDaemonIds: () => [fx.daemonId],
    dispatchLaunchMachineIntent: (intent) => {
      const launch = daemons.lifecycle.handoffLaunchMachineIntent(intent);
      launches.push(launch);
      return launch;
    },
  });
  const mcp = createExecutionCapabilityServer({
    database: fx.database,
    publicBaseUrl: "https://hub.test",
    outputs: new OutputExecutorRegistry(),
    completeExecution: (input) => daemons.lifecycle.completeAgentExecutionFromCallback(input),
  });

  const event = await fx.database.persistManualEvent({
    organizationId: fx.organizationId,
    projectId: trigger.runtimeProjectId,
    deliveryId: "outcomes-1",
    source: "manual.run",
    payload: { trigger: trigger.name },
    receivedAt: new Date(),
  });
  assert.equal(event.status, "accepted");
  await handler(event.event);
  await process();
  const [accepted] = await fx.database.findTriggerRunsByProviderEventReceiptId(
    event.event.providerEventReceiptId,
  );
  assert.ok(accepted);

  async function process() {
    await v2Engine.processAvailable();
    await Promise.all(launches.splice(0));
  }

  async function steps() {
    return fx.database.listWorkflowStepRunsForTriggerRun(accepted!.id);
  }

  return {
    fx,
    prompts,
    steps,
    process,
    run: () => fx.database.findTriggerRunById(accepted.id),
    /** Calls `hub.finish_execution` as the agent of the latest step, then lets the run advance. */
    async finish(args: Record<string, unknown>) {
      const executionId = (await steps()).at(-1)?.agentExecutionId;
      assert.ok(executionId);
      const token = deriveAgentExecutionCompletionToken(COMPLETION_SECRET, executionId);
      const response = await mcp.handle(
        new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "finish_execution", arguments: args },
          }),
        }),
        executionId,
      );
      const { result } = ToolCallSchema.parse(await readMcpMessage(response));
      await process();
      return { isError: result.isError === true, text: result.content[0]?.text };
    },
    async execution(stepIndex: number) {
      const id = (await steps())[stepIndex]?.agentExecutionId;
      assert.ok(id);
      const execution = await fx.database.findAgentExecutionById(id);
      assert.ok(execution);
      return execution;
    },
  };
}

const AGENT_TARGET = `    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex`;

const TRIAGE_YAML = `version: 2
name: triage-outcomes
on:
  manual.run: {}
initial: triage
states:
  triage:
    kind: agent
${AGENT_TARGET}
    prompt: Triage
    outcomes: [triaged_bug, needs_maintainer]
    output:
      type: object
      required: [summary]
      properties:
        summary: { type: string }
    on:
      triaged_bug:
        next: fix
      needs_maintainer:
        terminal: failed
        reason: needs_maintainer
  fix:
    kind: agent
${AGENT_TARGET}
    prompt: "\${{ steps.triage.outcome }}: \${{ steps.triage.outputs.summary }}"
    output:
      type: object
      properties:
        outcome: { type: string }
    on:
      ok:
        terminal: done
`;

describe("version 2 step outcomes", () => {
  it("stores the declared names with the launch and routes on the reported one", async () => {
    const triage = await startRun(TRIAGE_YAML);

    assert.deepEqual((await triage.execution(0)).launchIntent?.outcomes, [
      { id: "triaged_bug" },
      { id: "needs_maintainer" },
    ]);
    assert.deepEqual(await triage.finish({ outcome: "ok", output: { summary: "a bug" } }), {
      isError: true,
      text: "outcome must be one of: triaged_bug, needs_maintainer",
    });
    assert.equal((await triage.run())?.status, "running");
    assert.deepEqual(
      (await triage.steps()).map((step) => step.status),
      ["running"],
    );

    await triage.finish({ outcome: "triaged_bug", output: { summary: "a bug" } });

    const [first] = await triage.steps();
    assert.equal(first?.outcome, "triaged_bug");
    assert.deepEqual(first?.output, { summary: "a bug" });
    assert.deepEqual((await triage.execution(0)).result, {
      status: "succeeded",
      outcome: "triaged_bug",
      output: { summary: "a bug" },
    });
    // The launch resolves before the prompt reaches the daemon.
    await vi.waitFor(() => assert.equal(triage.prompts.at(-1), "triaged_bug: a bug"));
  });

  it("reports ok for a step that declares none, whatever its output says", async () => {
    const triage = await startRun(TRIAGE_YAML);
    await triage.finish({ outcome: "triaged_bug", output: { summary: "a bug" } });

    assert.equal((await triage.execution(1)).launchIntent?.outcomes, undefined);
    await triage.finish({ output: { outcome: "needs_maintainer" } });

    const second = (await triage.steps()).at(1);
    assert.equal(second?.outcome, "ok");
    assert.deepEqual(second?.output, { outcome: "needs_maintainer" });
    assert.equal((await triage.run())?.status, "succeeded");
  });

  it("keeps the outcome out of the output of a step without an output schema", async () => {
    const verdict = await startRun(`version: 2
name: verdict-only
on:
  manual.run: {}
initial: review
states:
  review:
    kind: agent
${AGENT_TARGET}
    prompt: Review
    outcomes: [approved]
    on:
      approved:
        terminal: done
`);

    await verdict.finish({ outcome: "approved" });

    const [step] = await verdict.steps();
    assert.equal(step?.outcome, "approved");
    assert.deepEqual(step?.output, { status: "succeeded" });
    assert.equal((await verdict.run())?.status, "succeeded");
  });
});

function githubWorkflow(routes: { waitCi: string; merge: string }) {
  return `version: 2
name: merge-on-green
on:
  manual.run: {}
initial: wait
states:
  wait:
    kind: github.wait_ci
    timeout: 30m
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 1
      head_sha: abc123
${routes.waitCi}
  merge:
    kind: github.merge_pr
    input:
      connection: getpaseo
      repo: getpaseo/paseo
      pr_number: 1
      expected_head_sha: abc123
      method: squash
${routes.merge}
`;
}

const ROUTED = {
  waitCi: `    on:
      green: { next: merge }
      "*": { terminal: failed }
    on_timeout: { terminal: failed, reason: ci_timed_out }`,
  merge: `    on:
      merged: { terminal: done }
      head_moved: { terminal: failed }
      conflict: { terminal: failed }`,
};

async function refusals(yaml: string): Promise<string[]> {
  const fx = await createWorkflowV2Fixture();
  onTestFinished(() => fx.close());
  await connectGitHub(fx);
  try {
    await fx.triggerStore.validate(yaml);
    return [];
  } catch (error) {
    assert.ok(error instanceof TriggerDocumentError);
    return error.issues.map((issue) => issue.message);
  }
}

describe("deploying a version 2 workflow", () => {
  it("accepts integration steps that route every outcome their integration lists", async () => {
    assert.deepEqual(await refusals(githubWorkflow(ROUTED)), []);
  });

  it("refuses a route for an outcome the integration cannot report", async () => {
    const waitCi = `    on:
      green: { next: merge }
      "*": { terminal: failed }
      timeout: { terminal: failed }
    on_timeout: { terminal: failed }`;

    assert.deepEqual(await refusals(githubWorkflow({ ...ROUTED, waitCi })), [
      'step "wait": "timeout" is not a declared outcome; route a timeout with on_timeout',
    ]);
  });

  it("refuses an integration outcome with no route", async () => {
    const merge = `    on:
      merged: { terminal: done }
      head_moved: { terminal: failed }`;

    assert.deepEqual(await refusals(githubWorkflow({ ...ROUTED, merge })), [
      'step "merge": outcome "conflict" has no route',
    ]);
  });
});

const approvalWorkflow = (name: string) => `version: 2
name: ${name}
on:
  manual.run: {}
initial: approve
states:
  approve:
    kind: gate
    title: Approve
    prompt: Ship it?
    choices:
      - { id: approve, label: Approve }
    timeout: 1m
    on:
      approve: { terminal: done }
    on_timeout: { terminal: failed, reason: nobody_answered }
`;

/** Rewrites a stored gate the way `@getpaseo/workflows` 0.2.1 compiled it: `timeout` inside `on`. */
async function storeAsOldShape(fx: WorkflowV2Fixture, runtimeProjectId: string) {
  await fx.runtime.query(
    `update project_configuration_revisions
        set workflow_ir = jsonb_set(
              workflow_ir #- '{states,approve,onTimeout}',
              '{states,approve,on,timeout}',
              workflow_ir #> '{states,approve,onTimeout}')
      where project_id = $1`,
    [runtimeProjectId],
  );
}

describe("a workflow stored in the old shape", () => {
  it("fails its own runs with the reason and leaves every other run alone", async () => {
    const fx = await createWorkflowV2Fixture();
    onTestFinished(() => fx.close());
    const other = await addOrganization(fx);
    let clock = new Date("2026-10-01T12:00:00.000Z");
    const startHub = () =>
      createDispatcherWithEngine({
        database: fx.database,
        entitlements: fx.entitlements,
        now: () => clock,
      });

    async function deploy(owner: typeof other, name: string, triggerId?: string) {
      const { trigger } = await owner.triggerStore.save({
        yaml: approvalWorkflow(name),
        userId: owner.userId,
        ...(triggerId === undefined ? {} : { triggerId }),
      });
      return { ...owner, trigger };
    }

    let deliveries = 0;
    async function run(
      hub: ReturnType<typeof startHub>,
      deployed: Awaited<ReturnType<typeof deploy>>,
    ) {
      deliveries += 1;
      const event = await fx.database.persistManualEvent({
        organizationId: deployed.organizationId,
        projectId: deployed.trigger.runtimeProjectId,
        deliveryId: `old-shape-${deliveries}`,
        source: "manual.run",
        payload: { trigger: deployed.trigger.name },
        receivedAt: clock,
      });
      assert.equal(event.status, "accepted");
      await hub.handler(event.event);
      await hub.v2Engine.processAvailable();
      return async () => {
        const [accepted] = await fx.database.findTriggerRunsByProviderEventReceiptId(
          event.event.providerEventReceiptId,
        );
        assert.ok(accepted?.outcome === "accepted");
        return { status: accepted.status, reason: accepted.failureReason };
      };
    }

    const before = startHub();
    const stale = await deploy(fx, "stale");
    const neighbour = await deploy(fx, "neighbour");
    const elsewhere = await deploy(other, "elsewhere");
    const staleRun = await run(before, stale);
    const neighbourRun = await run(before, neighbour);
    const elsewhereRun = await run(before, elsewhere);

    // Hub restarts on the new library with every wait already due.
    await storeAsOldShape(fx, stale.trigger.runtimeProjectId);
    clock = new Date("2026-10-01T12:05:00.000Z");
    const after = startHub();
    await after.v2Engine.processAvailable();

    const unreadable = {
      status: "failed",
      reason:
        'stored workflow can no longer be read, deploy it again: step "approve": "timeout" is not a declared outcome; route a timeout with on_timeout',
    };
    assert.deepEqual(await staleRun(), unreadable);
    assert.deepEqual(await neighbourRun(), { status: "failed", reason: "nobody_answered" });
    assert.deepEqual(await elsewhereRun(), { status: "failed", reason: "nobody_answered" });

    const staleAgain = await run(after, stale);
    assert.deepEqual(await staleAgain(), unreadable);

    const redeployed = await run(after, await deploy(fx, "stale", stale.trigger.id));
    assert.equal((await redeployed()).status, "waiting");
  });
});

describe("an agent running while Hub is upgraded", () => {
  it("can still finish, and its run then fails because the workflow is in the old shape", async () => {
    const review = await startRun(`version: 2
name: in-flight
on:
  manual.run: {}
initial: review
states:
  review:
    kind: agent
${AGENT_TARGET}
    prompt: Review
    max_loops: 2
    on:
      ok:
        terminal: done
    on_max_loops_exceeded:
      terminal: failed
`);
    await review.fx.runtime.query(
      `update project_configuration_revisions
          set workflow_ir = jsonb_set(
                workflow_ir #- '{states,review,onMaxLoopsExceeded}',
                '{states,review,on,max_loops_exceeded}',
                workflow_ir #> '{states,review,onMaxLoopsExceeded}')`,
    );

    assert.deepEqual(await review.finish({}), { isError: false, text: "Execution finished" });

    const run = await review.run();
    assert.ok(run?.outcome === "accepted");
    assert.equal(run.status, "failed");
    assert.match(run.failureReason ?? "", /^stored workflow can no longer be read/u);
    assert.deepEqual(
      (await review.steps()).map((step) => step.status),
      ["failed"],
    );
  });
});
