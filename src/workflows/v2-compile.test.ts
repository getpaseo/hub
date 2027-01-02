import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { TriggerDocumentError } from "../triggers/configuration/index.js";
import { compileWorkflowV2Document } from "./v2-compile.js";

function prTriggerYaml(filterBlock: string): string {
  return `
version: 2
name: pr_draft_filter
on:
  - event: github.pull_request_synchronized
    connection: getpaseo
    next: start
    filters:
      repo: getpaseo/hub
      from_users: [boudra]
${filterBlock}
states:
  start:
    kind: agent
    target:
      daemon: devbox
      cwd: /repo
    agent:
      provider: codex
    prompt: "Check PR"
    on:
      ok:
        finish: success
`;
}

function getPrYaml(options: { input?: string; outcomes?: string } = {}): string {
  const input =
    options.input ??
    `      connection: getpaseo
      repo: getpaseo/hub
      pr_number: "\${{ event.pull_request.number }}"`;
  const outcomes =
    options.outcomes ??
    `    on:
      found:
        finish: success
      not_found:
        finish: success`;
  return `
version: 2
name: fetch_pr
on:
  - event: github.pull_request_synchronized
    connection: getpaseo
    next: lookup
    filters:
      repo: getpaseo/hub
      from_users: [boudra]
states:
  lookup:
    kind: github.get_pr
    input:
${input}
${outcomes}
`;
}

describe("compileWorkflowV2Document (draft filter & github.get_pr)", () => {
  it("accepts draft: false and draft: true on GitHub PR triggers and rejects non-booleans", () => {
    const nonDraft = compileWorkflowV2Document(prTriggerYaml("      draft: false"));
    assert.equal(nonDraft.workflowIr.on[0]?.filters?.["draft"], false);

    const draftOnly = compileWorkflowV2Document(prTriggerYaml("      draft: true"));
    assert.equal(draftOnly.workflowIr.on[0]?.filters?.["draft"], true);

    const omitted = compileWorkflowV2Document(prTriggerYaml(""));
    assert.equal(omitted.workflowIr.on[0]?.filters?.["draft"], undefined);

    assert.throws(
      () => compileWorkflowV2Document(prTriggerYaml('      draft: "false"')),
      TriggerDocumentError,
    );
  });

  it("compiles github.get_pr with found/not_found outcomes and connection requirement", () => {
    const compiled = compileWorkflowV2Document(getPrYaml());
    assert.deepEqual(compiled.githubConnections, [
      { connection: "getpaseo", path: ["states", "lookup", "input", "connection"] },
    ]);
  });

  it("rejects github.get_pr with missing required input, unknown input, or unsupported outcome", () => {
    assert.throws(
      () =>
        compileWorkflowV2Document(
          getPrYaml({
            input: `      connection: getpaseo
      repo: getpaseo/hub`,
          }),
        ),
      /github\.get_pr requires input\.pr_number/u,
    );

    assert.throws(
      () =>
        compileWorkflowV2Document(
          getPrYaml({
            input: `      connection: getpaseo
      repo: getpaseo/hub
      pr_number: 42
      extra: true`,
          }),
        ),
      /unknown input "extra" for github\.get_pr/u,
    );

    assert.throws(
      () =>
        compileWorkflowV2Document(
          getPrYaml({
            outcomes: `    on:
      missing:
        finish: success`,
          }),
        ),
      TriggerDocumentError,
    );
  });
});
