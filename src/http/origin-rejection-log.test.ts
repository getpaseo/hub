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
    record({
      method: "POST",
      path,
      upgrade: false,
      secretState: "missing",
      hasCfRay: false,
      ...rest,
    });
  const summary = () =>
    logged.map(({ path, suppressed, overflow }) => [path, suppressed, overflow]);
  return { clock, logged, refuse, summary };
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

  it("limits each method, path, upgrade, and secretState separately", () => {
    const { refuse, summary } = start();
    refuse("/hook");
    refuse("/hook", { method: "GET" });
    refuse("/hook", { upgrade: true });
    refuse("/hook", { secretState: "mismatch" });
    refuse("/other");

    assert.equal(summary().length, 5);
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

  it("does not hide a mismatch behind a missing-secret overflow window", () => {
    const { clock, logged, refuse, summary } = start();
    for (let index = 0; index < 101; index += 1) {
      refuse(`/scan/${index}`, { method: "GET", secretState: "missing" });
    }
    refuse("/scan/100", { method: "GET", secretState: "mismatch" });
    refuse("/scan/101", { method: "GET", secretState: "missing" });
    refuse("/scan/101", { method: "GET", secretState: "mismatch" });

    assert.equal(summary().length, 102);
    assert.deepEqual(summary().at(-2), ["/scan/100", undefined, true]);
    assert.equal(logged.at(-2)?.["secretState"], "missing");
    assert.deepEqual(summary().at(-1), ["/scan/100", undefined, true]);
    assert.equal(logged.at(-1)?.["secretState"], "mismatch");

    clock.now = 60_000;
    for (let index = 0; index < 100; index += 1) {
      refuse(`/later/${index}`, { method: "GET", secretState: "missing" });
    }
    refuse("/scan/102", { method: "GET", secretState: "missing" });
    refuse("/scan/102", { method: "GET", secretState: "mismatch" });
    assert.deepEqual(summary().slice(-2), [
      ["/scan/102", 1, true],
      ["/scan/102", 1, true],
    ]);
    assert.equal(logged.at(-2)?.["secretState"], "missing");
    assert.equal(logged.at(-1)?.["secretState"], "mismatch");
  });

  it("cuts an oversized path", () => {
    const { refuse, summary } = start();
    refuse(`/${"a".repeat(10_000)}`);

    assert.equal(String(summary()[0]?.[0]).length, 256);
  });

  it("logs sanitized provenance fields and omits absent ones", () => {
    const { logged, refuse } = start();
    refuse("/api/auth/get-session", {
      host: `  paseo-cloud.fly.dev\r\n${"x".repeat(200)}  `,
      secretState: "mismatch",
      hasCfRay: true,
      flyClientIp: "  203.0.113.42\t ",
    });
    refuse("/api/auth/paseo/state", {
      host: "   \r\n  ",
      secretState: "missing",
      hasCfRay: false,
      flyClientIp: "   ",
    });

    const first = logged[0];
    assert.ok(first !== undefined);
    assert.equal(first["secretState"], "mismatch");
    assert.equal(first["hasCfRay"], true);
    assert.equal(first["flyClientIp"], "203.0.113.42");
    assert.equal(typeof first["host"], "string");
    assert.equal(String(first["host"]).length, 128);
    assert.doesNotMatch(String(first["host"]), /[\r\n\t]/u);

    const second = logged[1];
    assert.ok(second !== undefined);
    assert.equal(second["secretState"], "missing");
    assert.equal(second["hasCfRay"], false);
    assert.equal("host" in second, false);
    assert.equal("flyClientIp" in second, false);
  });

  it("does not include host or flyClientIp in the rate-limit key", () => {
    const { clock, logged, refuse, summary } = start();
    for (let index = 0; index < 150; index += 1) {
      refuse("/api/auth/get-session", {
        host: `scan-${index}.fly.dev`,
        flyClientIp: `198.51.100.${index % 255}`,
        hasCfRay: index % 2 === 0,
      });
    }
    assert.equal(summary().length, 1);
    assert.equal(logged[0]?.["host"], "scan-0.fly.dev");
    assert.equal(logged[0]?.["flyClientIp"], "198.51.100.0");

    clock.now = 60_000;
    refuse("/api/auth/get-session", {
      host: "hub.paseo.sh",
      flyClientIp: "172.64.0.1",
    });
    assert.deepEqual(summary(), [
      ["/api/auth/get-session", undefined, undefined],
      ["/api/auth/get-session", 149, undefined],
    ]);
  });
});
