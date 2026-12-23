import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { createOriginRejectionLog, type OriginRejection } from "./origin-rejection-log.js";

function start() {
  const clock = { now: 0 };
  const logged: Array<Record<string, unknown>> = [];
  const record = createOriginRejectionLog(
    { warn: (entry: Record<string, unknown>) => void logged.push(entry) },
    () => clock.now,
  );
  const refuse = (path: string, rest: Partial<OriginRejection> = {}) =>
    record({ method: "POST", path, upgrade: false, ...rest });
  const summary = () =>
    logged.map(({ path, suppressed, overflow }) => [path, suppressed, overflow]);
  return { clock, refuse, summary };
}

describe("origin rejection log", () => {
  it("logs a repeated refusal once a minute and counts what it left out", () => {
    const { clock, refuse, summary } = start();
    refuse("/hook");
    refuse("/hook");
    clock.now = 59_999;
    refuse("/hook");
    clock.now = 60_000;
    refuse("/hook");

    assert.deepEqual(summary(), [
      ["/hook", undefined, undefined],
      ["/hook", 2, undefined],
    ]);
  });

  it("limits each method, path and upgrade separately", () => {
    const { refuse, summary } = start();
    refuse("/hook");
    refuse("/hook", { method: "GET" });
    refuse("/hook", { upgrade: true });
    refuse("/other");

    assert.equal(summary().length, 4);
  });

  it("shares one entry among new paths once it is tracking too many", () => {
    const { clock, refuse, summary } = start();
    for (let index = 0; index < 1_000; index += 1) refuse(`/scan/${index}`);
    assert.equal(summary().length, 101);
    assert.deepEqual(summary().at(-1), ["/scan/100", undefined, true]);

    clock.now = 60_000;
    refuse("/hook");
    assert.deepEqual(summary().at(-1), ["/hook", undefined, undefined]);
    for (let index = 0; index < 100; index += 1) refuse(`/later/${index}`);
    assert.deepEqual(summary().at(-1), ["/later/99", 899, true]);
  });

  it("cuts an oversized path", () => {
    const { refuse, summary } = start();
    refuse(`/${"a".repeat(10_000)}`);

    assert.equal(String(summary()[0]?.[0]).length, 256);
  });
});
