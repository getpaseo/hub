import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { activityQuery } from "../activity/query-contract.js";
import { createHubApplication } from "../app.js";
import { OrganizationApiKeys } from "../auth/api-keys.js";
import { OrganizationCliCredentials } from "../auth/cli-credentials.js";
import { PublicCredentialAuthenticator } from "../auth/public-credentials.js";
import { parseProjectConfiguration } from "../configuration/store.js";
import { createDatabase } from "../db/pg.js";
import { embeddedDatabaseRuntime } from "../db/runtime/index.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { createDispatcherWithEngine } from "../dispatcher/index.js";
import { createMockWorkflowIntegration } from "../integrations/mock/index.js";
import { DispatchedManualRunSchema, ProblemSchema } from "../public-api/contracts.js";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { OrganizationTriggerStore } from "../triggers/store.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createMockIntegrationHarness(options: {
  readonly enableTestWorkflowIntegration: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-hub-wf-v2-mock-"));
  tempDirs.push(dir);
  const { runtime, locks } = await embeddedDatabaseRuntime(dir);
  await runtime.migrate();
  const database = createDatabase(runtime, locks);
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  const apiKeys = new OrganizationApiKeys(runtime, locks);
  const cliCredentials = new OrganizationCliCredentials(runtime);
  const authenticator = new PublicCredentialAuthenticator(apiKeys, cliCredentials);

  const orgA = `org_a_${randomUUID()}`;
  const orgB = `org_b_${randomUUID()}`;
  const userA = `user_a_${randomUUID()}`;
  const userB = `user_b_${randomUUID()}`;

  for (const [orgId, slug, userId, email] of [
    [orgA, `org-a-${randomUUID().slice(0, 8)}`, userA, `${userA}@example.test`],
    [orgB, `org-b-${randomUUID().slice(0, 8)}`, userB, `${userB}@example.test`],
  ] as const) {
    await runtime.query(`insert into organization (id, name, slug) values ($1, $2, $3)`, [
      orgId,
      slug,
      slug,
    ]);
    await runtime.query(
      `insert into "user" (id, name, email, email_verified) values ($1, 'Tester', $2, true)`,
      [userId, email],
    );
    await database.stampOrganizationEntitlements({
      organizationId: orgId,
      granted: UNLIMITED_TEMPLATE,
      planId: null,
      planVersion: "test",
      source: "provisioning",
      actor: null,
      reason: "test",
    });
  }

  const keyA = await apiKeys.create(orgA, userA, "key-a", [
    "configuration:validate",
    "configuration:install",
    "runs:dispatch",
  ]);
  const keyB = await apiKeys.create(orgB, userB, "key-b", [
    "configuration:validate",
    "configuration:install",
    "runs:dispatch",
  ]);
  const readOnlyKeyA = await apiKeys.create(orgA, userA, "readonly-a", ["projects:read"]);

  let nowMs = Date.now();
  const app = createHubApplication({
    database,
    entitlements,
    enableTestWorkflowIntegration: options.enableTestWorkflowIntegration,
    publicApi: { status: "enabled", authenticator },
    executionDeadlineClock: {
      now: () => nowMs,
      schedule: () => () => {},
    },
  });
  await app.hub.start();

  const validator = {
    validateAgentConfiguration: async () => ({ valid: true as const }),
  };

  return {
    runtime,
    database,
    app,
    orgA,
    orgB,
    userA,
    userB,
    secretA: keyA.secret,
    secretB: keyB.secret,
    readOnlySecretA: readOnlyKeyA.secret,
    getNow: () => new Date(nowMs),
    advanceByMs: (ms: number) => {
      nowMs += ms;
    },
    triggerStoreA: new OrganizationTriggerStore(database, orgA, validator, {
      enabledIntegrations: app.hub.enabledIntegrations,
    }),
    async postApi(path: string, secret: string | null, body: unknown) {
      return app.publicApi.handle(
        new Request(`https://hub.test${path}`, {
          method: "POST",
          headers: {
            ...(secret === null ? {} : { authorization: `Bearer ${secret}` }),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );
    },
    /** Installs the simulated-factory workflow through the public API. */
    async installFactory() {
      const response = await this.postApi("/api/v1/triggers/install", keyA.secret, {
        yaml: FULL_MOCK_WORKFLOW_YAML,
      });
      assert.equal(response.status, 201, await response.clone().text());
    },
    /** Dispatches a manual run of the simulated factory for one PR. */
    dispatchFactory(deliveryKey: string, pr: string) {
      return this.postApi("/api/v1/manual-runs", keyA.secret, {
        projectSlug: "ignored",
        trigger: "simulated-factory",
        actor: "mo",
        deliveryKey,
        input: { pr },
      });
    },
    async close() {
      await app.hub.stop();
      await database.close();
    },
  };
}

const FULL_MOCK_WORKFLOW_YAML = `version: 2
name: simulated-factory
on:
  - event: manual.run
    next: triage
inputs:
  pr:
    type: string
    default: "123"
key: "pr-\${{ inputs.pr }}"
on_conflict:
  active: keep
states:
  triage:
    kind: mock.step
    input:
      outcome: ok
      output:
        triaged: true
    on:
      ok:
        next: fix
      "*":
        finish: failed
  fix:
    kind: mock.step
    max_loops: 3
    input:
      outcomes_by_attempt: [conflict, ok]
      output:
        repo: getpaseo/paseo
      outputs_by_attempt:
        - sha: sha-attempt-1
        - sha: sha-attempt-2
    on:
      conflict:
        next: wait_ci
      ok:
        next: wait_ci
      "*":
        finish: failed
    on_max_loops_exceeded:
      finish: failed
      reason: max_loops_exceeded
  wait_ci:
    kind: mock.wait
    max_loops: 5
    timeout: 30m
    input:
      wait_key: "ci:pr-\${{ inputs.pr }}"
    on:
      red:
        next: fix
      green:
        next: cooldown
      dirty_or_behind:
        next: fix
    on_timeout:
      finish: failed
      reason: ci_timed_out
    on_max_loops_exceeded:
      finish: failed
      reason: wait_loops_exceeded
  cooldown:
    kind: sleep
    duration: 1s
    on:
      done:
        next: merge
  merge:
    kind: mock.step
    input:
      outcome: merged
      output:
        merged: true
    on:
      merged:
        finish: success
      "*":
        finish: failed
`;

async function expectTriggerDocumentError(
  operation: Promise<unknown>,
): Promise<TriggerDocumentError> {
  try {
    await operation;
  } catch (error) {
    assert.ok(error instanceof TriggerDocumentError);
    return error;
  }
  throw new Error("expected TriggerDocumentError");
}

describe("Workflows v2 mock integration (PGlite)", () => {
  it("rejects mock.* steps and returns 404 on POST /api/v1/workflows/mock-signals when disabled (default)", async () => {
    const fx = await createMockIntegrationHarness({ enableTestWorkflowIntegration: false });
    try {
      const storeError = await expectTriggerDocumentError(
        fx.triggerStoreA.validate(FULL_MOCK_WORKFLOW_YAML),
      );
      assert.ok(
        storeError.issues.some((issue) => issue.message.includes("unsupported integration step")),
      );

      const defaultStore = new OrganizationTriggerStore(fx.database, fx.orgA, {
        validateAgentConfiguration: async () => ({ valid: true as const }),
      });
      const defaultError = await expectTriggerDocumentError(
        defaultStore.validate(FULL_MOCK_WORKFLOW_YAML),
      );
      assert.ok(
        defaultError.issues.some((issue) => issue.message.includes("unsupported integration step")),
      );

      const installResponse = await fx.postApi("/api/v1/triggers/install", fx.secretA, {
        yaml: FULL_MOCK_WORKFLOW_YAML,
      });
      assert.equal(installResponse.status, 422);

      const signalResponse = await fx.postApi("/api/v1/workflows/mock-signals", fx.secretA, {
        waitKey: "ci:pr-123",
        outcome: "green",
      });
      assert.equal(signalResponse.status, 404);
    } finally {
      await fx.close();
    }
  });

  it("runs agentless multi-state mock workflow end-to-end with loops, mock.wait signals, sleep, org isolation, and Activity", async () => {
    const fx = await createMockIntegrationHarness({ enableTestWorkflowIntegration: true });
    try {
      const validated = await fx.triggerStoreA.validate(FULL_MOCK_WORKFLOW_YAML);
      assert.equal(validated.format, "workflow_v2");
      assert.equal(validated.workflow.environments.length, 0);

      const { trigger } = await fx.triggerStoreA.save({
        yaml: FULL_MOCK_WORKFLOW_YAML,
        userId: fx.userA,
      });
      assert.equal(trigger.format, "workflow_v2");

      // Agentless v2 revisions parse cleanly via parseProjectConfiguration without weakening v1.
      const revision = await fx.database.findActiveProjectConfiguration(trigger.runtimeProjectId);
      assert.ok(revision !== undefined);
      const parsedConfig = parseProjectConfiguration(revision);
      assert.deepEqual(parsedConfig, { environments: [], triggers: [] });

      // Dispatch manual run via public API.
      const manualRes = await fx.postApi("/api/v1/manual-runs", fx.secretA, {
        projectSlug: "ignored-for-org-trigger",
        trigger: "simulated-factory",
        actor: "mo",
        deliveryKey: "mock-e2e-1",
        input: { pr: "123" },
      });
      assert.equal(manualRes.status, 200, await manualRes.clone().text());
      const manualBody = DispatchedManualRunSchema.parse(await manualRes.json());
      const runId = manualBody.triggerRunId;

      // Worker advances triage -> fix#1 -> wait_ci#1 (suspended in workflow_waits, 0 agent executions).
      await fx.app.hub.processWorkflowOutbox();
      const afterStart = await fx.database.findTriggerRunById(runId);
      assert.equal(afterStart?.status, "waiting");
      assert.equal(afterStart?.currentState, "wait_ci");

      const waitsAfterStart = await fx.database
        .workflowStore({ organizationId: fx.orgA })
        .listSuspendedWaits("integration");
      assert.equal(waitsAfterStart.length, 1);
      assert.equal(waitsAfterStart[0]?.wait.kind, "integration");
      if (waitsAfterStart[0]?.wait.kind === "integration") {
        assert.equal(waitsAfterStart[0].wait.waitKey, "ci:pr-123");
      }

      const executions = await fx.runtime.query(`select id from agent_executions`);
      assert.equal(executions.rows.length, 0);

      // Auth boundary checks on mock-signals endpoint.
      const unauthSignal = await fx.postApi("/api/v1/workflows/mock-signals", null, {
        waitKey: "ci:pr-123",
        outcome: "red",
      });
      assert.equal(unauthSignal.status, 401);

      const forbiddenSignal = await fx.postApi(
        "/api/v1/workflows/mock-signals",
        fx.readOnlySecretA,
        {
          waitKey: "ci:pr-123",
          outcome: "red",
        },
      );
      assert.equal(forbiddenSignal.status, 403);

      // Org isolation: org B cannot signal org A's suspended wait.
      const crossOrgSignal = await fx.postApi("/api/v1/workflows/mock-signals", fx.secretB, {
        waitKey: "ci:pr-123",
        outcome: "green",
      });
      assert.equal(crossOrgSignal.status, 200);
      assert.deepEqual(await crossOrgSignal.json(), { ok: true, matchedRuns: 0 });
      await fx.app.hub.processWorkflowOutbox();
      assert.equal((await fx.database.findTriggerRunById(runId))?.status, "waiting");

      // Send "red" signal for org A -> queued on worker -> wakes fix#2 -> suspends at wait_ci#2.
      const redSignal = await fx.postApi("/api/v1/workflows/mock-signals", fx.secretA, {
        waitKey: "ci:pr-123",
        outcome: "red",
        output: { failed_check: "lint" },
      });
      assert.equal(redSignal.status, 200);
      assert.deepEqual(await redSignal.json(), { ok: true, matchedRuns: 1 });

      await fx.app.hub.processWorkflowOutbox();
      const afterRed = await fx.database.findTriggerRunById(runId);
      assert.equal(afterRed?.status, "waiting");
      assert.equal(afterRed?.currentState, "wait_ci");

      const stepsAfterRed = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      const fixAttempt2 = stepsAfterRed.find((s) => s.stepId === "fix" && s.attempt === 2);
      assert.equal(fixAttempt2?.status, "succeeded");
      assert.deepEqual(fixAttempt2?.output, { repo: "getpaseo/paseo", sha: "sha-attempt-2" });

      // Send "green" signal -> wakes -> enters sleep (1s).
      const greenSignal = await fx.postApi("/api/v1/workflows/mock-signals", fx.secretA, {
        waitKey: "ci:pr-123",
        outcome: "green",
        output: { passed: true },
      });
      assert.equal(greenSignal.status, 200);
      assert.deepEqual(await greenSignal.json(), { ok: true, matchedRuns: 1 });

      await fx.app.hub.processWorkflowOutbox();
      const duringSleep = await fx.database.findTriggerRunById(runId);
      assert.equal(duringSleep?.status, "waiting");
      assert.equal(duringSleep?.currentState, "cooldown");

      // Advance 1s -> sleep wakes -> merge completes -> run succeeds.
      fx.advanceByMs(1_500);
      await fx.app.hub.processWorkflowOutbox();

      const finalRun = await fx.database.findTriggerRunById(runId);
      assert.equal(finalRun?.status, "succeeded");

      const allSteps = await fx.database.listWorkflowStepRunsForTriggerRun(runId);
      assert.deepEqual(
        allSteps.map((s) => ({
          stepId: s.stepId,
          attempt: s.attempt,
          status: s.status,
          outcome: s.outcome,
        })),
        [
          { stepId: "triage", attempt: 1, status: "succeeded", outcome: "ok" },
          { stepId: "fix", attempt: 1, status: "succeeded", outcome: "conflict" },
          { stepId: "wait_ci", attempt: 1, status: "succeeded", outcome: "red" },
          { stepId: "fix", attempt: 2, status: "succeeded", outcome: "ok" },
          { stepId: "wait_ci", attempt: 2, status: "succeeded", outcome: "green" },
          { stepId: "cooldown", attempt: 1, status: "succeeded", outcome: "done" },
          { stepId: "merge", attempt: 1, status: "succeeded", outcome: "merged" },
        ],
      );
      const mergeStep = allSteps.find((s) => s.stepId === "merge");
      assert.deepEqual(mergeStep?.output, { merged: true });

      // Activity lists and opens the agentless v2 run with all attempts.
      const list = await fx.database.activity.listRuns(
        fx.orgA,
        activityQuery({ range: "all" }),
        fx.getNow(),
      );
      assert.equal(list.total, 1);
      assert.equal(list.rows[0]?.status, "succeeded");
      assert.equal(list.rows[0]?.daemon, null);
      assert.equal(list.rows[0]?.agent, null);

      const detail = await fx.database.activity.findRun(fx.orgA, runId, fx.getNow());
      assert.ok(detail !== undefined);
      assert.equal(detail.steps.length, 7);
      assert.deepEqual(
        detail.steps.map(({ stepId, outcome }) => ({ stepId, outcome })),
        allSteps.map(({ stepId, outcome }) => ({ stepId, outcome })),
      );
    } finally {
      await fx.close();
    }
  });

  it("tells a caller their dispatch was ignored because the subject already has an active run", async () => {
    const fx = await createMockIntegrationHarness({ enableTestWorkflowIntegration: true });
    try {
      await fx.installFactory();
      const dispatch = (deliveryKey: string) => fx.dispatchFactory(deliveryKey, "321");

      const first = await dispatch("first");
      assert.equal(first.status, 200);
      const { triggerRunId } = DispatchedManualRunSchema.parse(await first.json());
      await fx.app.hub.processWorkflowOutbox();

      // Replaying the accepted delivery answers with its own run, not an ignored dispatch.
      const replay = await dispatch("first");
      assert.equal(replay.status, 200, await replay.clone().text());
      assert.equal(DispatchedManualRunSchema.parse(await replay.json()).triggerRunId, triggerRunId);

      const ignored = await dispatch("second");
      assert.equal(ignored.status, 409, await ignored.clone().text());
      const problem = ProblemSchema.parse(await ignored.json());
      assert.equal(problem.code, "dispatch_conflict");
      assert.match(problem.detail, /active run already exists for this subject/);
      assert.doesNotMatch(problem.detail, /retry/i);
    } finally {
      await fx.close();
    }
  });

  it("stores a timed-out mock.wait as timed_out, with no outcome, and takes on_timeout", async () => {
    const fx = await createMockIntegrationHarness({ enableTestWorkflowIntegration: true });
    try {
      await fx.installFactory();

      const manualRes = await fx.dispatchFactory("mock-timeout-1", "456");
      assert.equal(manualRes.status, 200);
      const { triggerRunId } = DispatchedManualRunSchema.parse(await manualRes.json());

      await fx.app.hub.processWorkflowOutbox();
      assert.equal((await fx.database.findTriggerRunById(triggerRunId))?.status, "waiting");

      // Advance past 30m wait timeout.
      fx.advanceByMs(31 * 60_000);
      await fx.app.hub.processWorkflowOutbox();

      const timedOutRun = await fx.database.findTriggerRunById(triggerRunId);
      assert.equal(timedOutRun?.status, "failed");
      assert.equal(timedOutRun?.failureReason, "ci_timed_out");

      const steps = await fx.database.listWorkflowStepRunsForTriggerRun(triggerRunId);
      const waitStep = steps.find((s) => s.stepId === "wait_ci");
      assert.equal(waitStep?.status, "timed_out");
      assert.equal(waitStep?.outcome, null);
    } finally {
      await fx.close();
    }
  });

  it("rejects step-level auth on mock steps and never executes mock signals inline before the worker runs", async () => {
    const fx = await createMockIntegrationHarness({ enableTestWorkflowIntegration: true });
    try {
      const badAuthYaml = `version: 2
name: bad-mock-auth
on:
  - event: manual.run
    next: step_one
states:
  step_one:
    kind: mock.step
    auth:
      github:
        connection: gh
    on:
      "*":
        finish: success
`;
      const authError = await expectTriggerDocumentError(fx.triggerStoreA.validate(badAuthYaml));
      assert.ok(
        authError.issues.some(
          (issue) =>
            issue.path.join(".") === "states.step_one.auth" &&
            issue.message.includes("does not support step-level auth"),
        ),
      );

      // Verify serialized queue behavior without starting background interval:
      // ingestSignal only queues pending signal + wakeup; run advances only on processAvailable().
      const { trigger } = await fx.triggerStoreA.save({
        yaml: FULL_MOCK_WORKFLOW_YAML,
        userId: fx.userA,
      });
      const { handler, v2Engine } = createDispatcherWithEngine({
        database: fx.database,
        entitlements: null,
        integrations: [createMockWorkflowIntegration()],
      });
      const persisted = await fx.database.persistManualEvent({
        organizationId: fx.orgA,
        projectId: trigger.runtimeProjectId,
        deliveryId: "mock-no-inline-exec",
        source: "manual.run",
        payload: { trigger: "simulated-factory", input: { pr: "789" } },
        receivedAt: fx.getNow(),
      });
      assert.equal(persisted.status, "accepted");
      await handler(persisted.event);
      const [run] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        persisted.event.providerEventReceiptId,
      );
      assert.ok(run !== undefined);
      // Before worker runs: run stays queued/running with zero step runs.
      assert.equal((await fx.database.listWorkflowStepRunsForTriggerRun(run.id)).length, 0);

      await v2Engine.processAvailable();
      assert.equal((await fx.database.findTriggerRunById(run.id))?.status, "waiting");

      const signalResult = await v2Engine.ingestSignal(
        {
          id: "sig-no-inline",
          type: "mock.signal",
          payload: { waitKey: "ci:pr-789", outcome: "green", output: { ok: true } },
          occurredAt: fx.getNow(),
        },
        { organizationId: fx.orgA },
      );
      assert.deepEqual(signalResult.enqueuedRunIds, [run.id]);
      // Before worker runs: run MUST still be waiting (zero inline execution).
      assert.equal((await fx.database.findTriggerRunById(run.id))?.status, "waiting");
      assert.equal((await fx.database.peekV2WorkflowSignals(run.id)).length, 1);

      await v2Engine.processAvailable();
      const afterGreen = await fx.database.findTriggerRunById(run.id);
      assert.equal(afterGreen?.outcome, "accepted");
      if (afterGreen?.outcome === "accepted") {
        assert.equal(afterGreen.currentState, "cooldown");
      }

      // Verify concurrent runs with different subject keys keep independent attempt counts.
      const runB1 = await fx.database.persistManualEvent({
        organizationId: fx.orgA,
        projectId: trigger.runtimeProjectId,
        deliveryId: "mock-concurrent-1",
        source: "manual.run",
        payload: { trigger: "simulated-factory", input: { pr: "901" } },
        receivedAt: fx.getNow(),
      });
      const runB2 = await fx.database.persistManualEvent({
        organizationId: fx.orgA,
        projectId: trigger.runtimeProjectId,
        deliveryId: "mock-concurrent-2",
        source: "manual.run",
        payload: { trigger: "simulated-factory", input: { pr: "902" } },
        receivedAt: fx.getNow(),
      });
      assert.equal(runB1.status, "accepted");
      assert.equal(runB2.status, "accepted");
      await Promise.all([handler(runB1.event), handler(runB2.event)]);
      await v2Engine.processAvailable();

      const [r1] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        runB1.event.providerEventReceiptId,
      );
      const [r2] = await fx.database.findTriggerRunsByProviderEventReceiptId(
        runB2.event.providerEventReceiptId,
      );
      assert.ok(r1 !== undefined && r2 !== undefined);
      // Advance only r1 to fix#2 while r2 stays at wait_ci#1.
      await v2Engine.ingestSignal(
        {
          id: "sig-901-red",
          type: "mock.signal",
          payload: { waitKey: "ci:pr-901", outcome: "red" },
          occurredAt: fx.getNow(),
        },
        { organizationId: fx.orgA },
      );
      await v2Engine.processAvailable();
      const r1Fix2 = (await fx.database.listWorkflowStepRunsForTriggerRun(r1.id)).find(
        (s) => s.stepId === "fix" && s.attempt === 2,
      );
      const r2Fix1 = (await fx.database.listWorkflowStepRunsForTriggerRun(r2.id)).find(
        (s) => s.stepId === "fix" && s.attempt === 1,
      );
      assert.equal(r1Fix2?.outcome, "ok");
      assert.equal(r2Fix1?.outcome, "conflict");
    } finally {
      await fx.close();
    }
  });
});
