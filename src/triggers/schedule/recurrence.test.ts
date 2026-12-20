import { scheduleYaml } from "./test-fixture.js";
import { describe, expect, it } from "vitest";
import { RecurrenceSchema, nextOccurrence, type Recurrence } from "./recurrence.js";
import { compileTriggerDocument, parseTriggerDocument } from "../configuration/index.js";
import { patchTriggerYaml, projectTriggerForm } from "../configuration/editor.js";

const daily: Recurrence = {
  start: "2026-01-01T09:00:00",
  rule: "FREQ=DAILY;BYHOUR=9,17",
  timezone: "Europe/Berlin",
};
const next = (rule: Recurrence, after: string) =>
  nextOccurrence(rule, new Date(after))?.toISOString();

describe("calendar recurrence", () => {
  it("orders distinct daily times strictly after the given instant", () => {
    expect(next(daily, "2026-09-09T07:00:00Z")).toBe("2026-09-09T15:00:00.000Z");
    expect(next(daily, "2026-09-09T15:00:00Z")).toBe("2026-09-10T07:00:00.000Z");
  });
  it("supports selected weekdays and multiple times", () => {
    const weekly: Recurrence = { ...daily, rule: "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=9,17" };
    expect(next(weekly, "2026-09-09T07:00:00Z")).toBe("2026-09-11T07:00:00.000Z");
    expect(next(weekly, "2026-09-11T15:00:00Z")).toBe("2026-09-14T07:00:00.000Z");
  });
  it("skips a spring gap and runs an autumn fold only at its earlier instant", () => {
    const rule: Recurrence = { ...daily, rule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=30" };
    expect(next(rule, "2026-03-28T02:00:00Z")).toBe("2026-03-30T00:30:00.000Z");
    expect(next(rule, "2026-10-24T02:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    expect(next(rule, "2026-10-25T00:30:00Z")).toBe("2026-10-26T01:30:00.000Z");
  });
  it("handles half-hour DST changes and non-hour timezone offsets", () => {
    expect(
      next(
        { start: "2026-01-01T02:15:00", rule: "FREQ=DAILY", timezone: "Australia/Lord_Howe" },
        "2026-10-03T00:00:00Z",
      ),
    ).toBe("2026-10-04T15:15:00.000Z");
    expect(
      next(
        { start: "2026-01-01T09:00:00", rule: "FREQ=DAILY", timezone: "Asia/Kathmandu" },
        "2026-09-09T00:00:00Z",
      ),
    ).toBe("2026-09-09T03:15:00.000Z");
  });
  it.each([
    { ...daily, times: [] },
    { ...daily, times: ["25:00"] },
    { ...daily, times: ["09:00", "09:00"] },
    { ...daily, timezone: "Mars/Olympus" },
    { ...daily, frequency: "weekly", days: [] },
    { ...daily, frequency: "daily", days: ["monday"] },
  ])("rejects invalid recurrence %#", (rule) => {
    expect(RecurrenceSchema.safeParse(rule).success).toBe(false);
  });
});

it("round trips recurrence through YAML, compiler and the existing execution form", () => {
  const projection = projectTriggerForm(scheduleYaml);
  expect(projection.status).toBe("editable");
  if (projection.status !== "editable") throw new Error(projection.reason);
  const yaml = patchTriggerYaml(scheduleYaml, {
    ...projection.value,
    recurrence: {
      start: "2026-01-01T08:15:00",
      rule: "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8,16;BYMINUTE=15,45;BYSETPOS=1,4,5,8",
      timezone: "America/New_York",
    },
  });
  const parsed = parseTriggerDocument(yaml);
  expect(parsed.on["schedule.tick"]?.recurrence).toEqual({
    start: "2026-01-01T08:15:00",
    rule: "FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=8,16;BYMINUTE=15,45;BYSETPOS=1,4,5,8",
    timezone: "America/New_York",
  });
  expect(parsed.run.agent).toEqual({
    provider: "codex",
    mode: "full-access",
    thinkingOptionId: "low",
  });
  expect(yaml).toContain("# scheduled scan");
  expect(compileTriggerDocument(yaml).events[0]?.on).toBe("schedule.tick");
  expect(projectTriggerForm(yaml)).toMatchObject({
    status: "editable",
    value: { recurrence: parsed.on["schedule.tick"]?.recurrence },
  });
});

describe("schedule max_concurrency schema and editor", () => {
  it("parses and compiles optional positive integer max_concurrency on schedule.tick", () => {
    const withConcurrency = scheduleYaml.replace(
      "timezone: Europe/Berlin\n",
      "timezone: Europe/Berlin\n    max_concurrency: 3\n",
    );
    const compiled = compileTriggerDocument(withConcurrency);
    expect(compiled.authored.on["schedule.tick"]?.max_concurrency).toBe(3);
    expect(compiled.events[0]?.maxConcurrency).toBe(3);

    // Omitting max_concurrency leaves it undefined (ScheduleRepository defaults to 1).
    const defaultCompiled = compileTriggerDocument(scheduleYaml);
    expect(defaultCompiled.authored.on["schedule.tick"]?.max_concurrency).toBeUndefined();
    expect(defaultCompiled.events[0]?.maxConcurrency).toBeUndefined();
  });

  it.each(["0", "-1", "1.5", '"2"'])("rejects invalid max_concurrency %s", (invalid) => {
    const yaml = scheduleYaml.replace(
      "timezone: Europe/Berlin\n",
      `timezone: Europe/Berlin\n    max_concurrency: ${invalid}\n`,
    );
    expect(() => parseTriggerDocument(yaml)).toThrow();
  });

  it("rejects max_concurrency on non-schedule events", () => {
    const yaml = scheduleYaml.replace(
      '  schedule.tick:\n    recurrence:\n      start: "2026-01-01T09:00:00"\n      rule: "FREQ=DAILY;BYHOUR=9,17"\n      timezone: Europe/Berlin\n',
      "  manual.run:\n    max_concurrency: 2\n",
    );
    expect(() => parseTriggerDocument(yaml)).toThrow(
      /max_concurrency is only supported for schedule\.tick/,
    );
  });

  it("preserves max_concurrency on schedule edits and removes it when switching event", () => {
    const withConcurrency = scheduleYaml.replace(
      "timezone: Europe/Berlin\n",
      "timezone: Europe/Berlin\n    max_concurrency: 2\n",
    );
    const projection = projectTriggerForm(withConcurrency);
    expect(projection.status).toBe("editable");
    if (projection.status !== "editable") throw new Error(projection.reason);

    const edited = patchTriggerYaml(withConcurrency, {
      ...projection.value,
      prompt: "Updated prompt",
    });
    expect(parseTriggerDocument(edited).on["schedule.tick"]?.max_concurrency).toBe(2);

    const switched = patchTriggerYaml(withConcurrency, {
      ...projection.value,
      event: "manual.run",
    });
    expect(parseTriggerDocument(switched).on["manual.run"]?.max_concurrency).toBeUndefined();
  });
});
