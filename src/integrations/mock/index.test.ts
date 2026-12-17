import assert from "node:assert/strict";
import type { IntegrationContext, JsonObject } from "@getpaseo/workflows";
import type { IntegrationStepIR } from "@getpaseo/workflows/ir";
import { describe, it } from "vitest";
import {
  createMockWaitSignalEvent,
  createMockWorkflowIntegration,
  MOCK_WAIT_SIGNAL_EVENT,
  MOCK_WORKFLOW_INTEGRATION_ID,
  parseMockSignalRequest,
  validateMockIntegrationStep,
} from "./index.js";

function createTestContext(attempt?: number): IntegrationContext & { readonly attempt?: number } {
  return {
    scopeId: "org-test",
    storage: {
      async get() {
        return undefined;
      },
      async set() {},
      async delete() {},
      async list() {
        return [];
      },
      async withLock(_key, _ttlMs, fn) {
        return fn();
      },
    },
    connections: {
      async get() {
        return undefined;
      },
      async list() {
        return [];
      },
    },
    ingest: async () => {},
    fetch: globalThis.fetch,
    log: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    now: () => new Date("2026-10-01T12:00:00.000Z"),
    ...(attempt === undefined ? {} : { attempt }),
  };
}

describe("mock workflow integration", () => {
  it("executes mock.step with static outcome/output and 1-indexed attempt overrides", async () => {
    const integration = createMockWorkflowIntegration();
    assert.equal(integration.id, MOCK_WORKFLOW_INTEGRATION_ID);
    const mockStep = integration.steps?.["step"];
    assert.ok(mockStep !== undefined);

    const defaultRes = await mockStep.execute({}, createTestContext(1));
    assert.deepEqual(defaultRes, {
      status: "completed",
      outcome: "ok",
      output: {},
    });

    const scriptedInput: JsonObject = {
      outcome: "fallback",
      outcomes_by_attempt: ["red", "green"],
      output: { shared: true, step: "fix" },
      outputs_by_attempt: [{ attemptLabel: "first", sha: "sha-1" }, { sha: "sha-2" }],
    };

    const attempt1 = await mockStep.execute(scriptedInput, createTestContext(1));
    assert.deepEqual(attempt1, {
      status: "completed",
      outcome: "red",
      output: { shared: true, step: "fix", attemptLabel: "first", sha: "sha-1" },
    });

    const attempt2 = await mockStep.execute(scriptedInput, createTestContext(2));
    assert.deepEqual(attempt2, {
      status: "completed",
      outcome: "green",
      output: { shared: true, step: "fix", sha: "sha-2" },
    });

    const attempt5 = await mockStep.execute(scriptedInput, createTestContext(5));
    assert.deepEqual(attempt5, {
      status: "completed",
      outcome: "green",
      output: { shared: true, step: "fix", sha: "sha-2" },
    });

    await assert.rejects(
      () => mockStep.execute({ outcomes_by_attempt: ["red", "green"] }, createTestContext()),
      /requires step attempt context/u,
    );
  });

  it("suspends mock.wait without coalescing and completes on matching signal or timeout", async () => {
    const integration = createMockWorkflowIntegration();
    const mockWait = integration.steps?.["wait"];
    assert.ok(mockWait !== undefined);
    assert.notEqual(mockWait.coalesceSignals, true);

    const waitInput: JsonObject = { wait_key: "ci:pr-123", timeout_outcome: "ci_timed_out" };
    const startResult = await mockWait.execute(waitInput, createTestContext());
    assert.deepEqual(startResult, {
      status: "suspended",
      waitKey: "ci:pr-123",
    });

    const unrelated = createMockWaitSignalEvent({
      waitKey: "ci:pr-999",
      outcome: "green",
      output: { passed: true },
    });
    assert.equal(unrelated.type, MOCK_WAIT_SIGNAL_EVENT);
    assert.equal(mockWait.matchesWaitEvent?.(unrelated, waitInput), false);
    assert.deepEqual(await mockWait.onEvent?.(unrelated, waitInput, createTestContext()), {
      status: "still_waiting",
    });

    const matching = createMockWaitSignalEvent({
      waitKey: "ci:pr-123",
      outcome: "red",
      output: { failed_check: "unit" },
    });
    assert.equal(mockWait.matchesWaitEvent?.(matching, waitInput), true);
    assert.deepEqual(await mockWait.onEvent?.(matching, waitInput, createTestContext()), {
      status: "completed",
      outcome: "red",
      output: { failed_check: "unit" },
    });

    assert.deepEqual(await mockWait.onTimeout?.(waitInput, createTestContext()), {
      status: "completed",
      outcome: "ci_timed_out",
      output: { timed_out: true },
    });

    assert.deepEqual(await mockWait.onTimeout?.({ wait_key: "ci:pr-1" }, createTestContext()), {
      status: "completed",
      outcome: "timeout",
      output: { timed_out: true },
    });
  });

  it("validates mock integration steps and rejects step-level auth, unknown keys, and missing wait_key", () => {
    const validStep: IntegrationStepIR = {
      id: "triage",
      kind: "integration",
      integration: "mock",
      step: "step",
      input: { outcome: { kind: "literal", value: "ok" } },
      on: {},
    };
    assert.deepEqual(validateMockIntegrationStep("triage", validStep), []);

    const badAuthStep: IntegrationStepIR = {
      id: "triage",
      kind: "integration",
      integration: "mock",
      step: "step",
      input: { unknown_key: { kind: "literal", value: 1 } },
      auth: { github: { connection: "gh" } },
      on: {},
    };
    const issues = validateMockIntegrationStep("triage", badAuthStep);
    assert.equal(issues.length, 2);
    assert.deepEqual(
      issues.map((issue) => issue.path),
      [
        ["states", "triage", "input", "unknown_key"],
        ["states", "triage", "auth"],
      ],
    );

    const missingWaitKey: IntegrationStepIR = {
      id: "wait_ci",
      kind: "integration",
      integration: "mock",
      step: "wait",
      input: {},
      on: {},
    };
    assert.deepEqual(validateMockIntegrationStep("wait_ci", missingWaitKey), [
      {
        path: ["states", "wait_ci", "input", "wait_key"],
        message: "mock.wait requires input.wait_key",
      },
    ]);

    const dynamicWaitKey: IntegrationStepIR = {
      id: "wait_ci",
      kind: "integration",
      integration: "mock",
      step: "wait",
      input: {
        wait_key: {
          kind: "template",
          parts: ["ci:", { kind: "path", path: { namespace: "inputs", name: "pr" } }],
        },
      },
      on: {},
    };
    assert.deepEqual(validateMockIntegrationStep("wait_ci", dynamicWaitKey), []);
  });

  it("parses mock signal request payloads strictly", () => {
    assert.deepEqual(
      parseMockSignalRequest({ waitKey: "ci:pr-1", outcome: "green", output: { sha: "abc" } }),
      {
        success: true,
        data: { waitKey: "ci:pr-1", outcome: "green", output: { sha: "abc" } },
      },
    );
    const blankKey = parseMockSignalRequest({ waitKey: "   ", outcome: "green" });
    assert.equal(blankKey.success, false);
    const extraKey = parseMockSignalRequest({ waitKey: "k", outcome: "ok", extra: true });
    assert.equal(extraKey.success, false);
  });
});
