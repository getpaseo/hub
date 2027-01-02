import { describe, expect, it } from "vitest";
import type { HomeSnapshot } from "./functions.js";
import { homeRunSummary } from "./panel.js";

function zeroRuns(overrides: Partial<HomeSnapshot["runs"]> = {}): HomeSnapshot["runs"] {
  return {
    queued: 0,
    running: 0,
    waiting: 0,
    paused: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    rejected: 0,
    ...overrides,
  };
}

describe("homeRunSummary", () => {
  it("counts skipped runs in total and failureRate without counting them as failed", () => {
    expect(homeRunSummary(zeroRuns({ skipped: 3 }))).toEqual({
      total: 3,
      failed: 0,
      failureRate: "0%",
    });

    expect(homeRunSummary(zeroRuns({ succeeded: 5, skipped: 3, failed: 2 }))).toEqual({
      total: 10,
      failed: 2,
      failureRate: "20.0%",
    });
  });

  it("reports null failureRate when no runs exist", () => {
    expect(homeRunSummary(zeroRuns())).toEqual({
      total: 0,
      failed: 0,
      failureRate: null,
    });
  });
});
