import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { compileWorkflowYaml } from "@getpaseo/workflows/yaml";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import { compileLegacyTriggerToWorkflowIR } from "./compile-legacy.js";

const SAMPLE_HUB_TRIGGER_YAML = `
name: paseo-priority-review
enabled: true
on:
  github.pull_request_label_added:
    connection: getpaseo-github
    filters:
      repo: getpaseo/paseo
      label: priority-review
      from_users: [octocat]
inputs:
  strict:
    type: boolean
    default: true
run:
  target:
    daemon: factory
    cwd: /home/paseo/dev/paseo
    worktree:
      mode: branch-off
      base: origin/main
      newBranch: priority-review-\${{ paseo.execution.id }}
  agent:
    provider: claude
    model: claude-opus-5-5
    mode: bypassPermissions
    thinkingOptionId: medium
  continuation:
    mode: new
  max_runtime: 30m
  idle_timeout: 10m
  github:
    connection: getpaseo-github
    repositories: [getpaseo/paseo]
    permissions: { contents: read, pull_requests: write }
  output:
    schema:
      type: object
      additionalProperties: false
      required: [verdict]
      properties:
        verdict: { enum: [approved, changes_requested] }
  prompt: |
    Review PR with strict=\${{ paseo.inputs.strict }} and context \${{ paseo.context }}.
`;

describe("compileLegacyTriggerToWorkflowIR", () => {
  it("compiles a 1-state Hub trigger into valid WorkflowIR matching @getpaseo/workflows/yaml", () => {
    const directIr = compileWorkflowYaml(SAMPLE_HUB_TRIGGER_YAML);
    const compiled = compileTriggerDocument(SAMPLE_HUB_TRIGGER_YAML);
    const trigger = compiled.events[0]!;
    const environment =
      compiled.environment.kind === "daemon"
        ? { ...compiled.environment, daemonId: "daemon-1" }
        : compiled.environment;
    const legacyIr = compileLegacyTriggerToWorkflowIR(trigger, {
      environments: [environment],
    });

    assert.equal(legacyIr.id, directIr.id);
    assert.equal(legacyIr.initial, "run");
    const step = legacyIr.states["run"];
    assert.ok(step && step.kind === "agent");
    assert.deepEqual(step.outputSchema, {
      type: "object",
      additionalProperties: false,
      required: ["verdict"],
      properties: { verdict: { enum: ["approved", "changes_requested"] } },
    });
    assert.ok("*" in step.on);
  });
});
