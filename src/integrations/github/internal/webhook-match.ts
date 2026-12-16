import type { JsonObject, NormalizedIntegrationEvent } from "@getpaseo/workflows";
import { parseGitHubRepo, parsePositivePrNumber } from "./schemas.js";

export const GITHUB_WAIT_CI_POLL_EVENT = "github.wait_ci_poll";
export const DEFAULT_GITHUB_WAIT_CI_POLL_INTERVAL_MS = 10 * 60_000;

export const GITHUB_WAIT_SIGNAL_SOURCES = new Set<string>([
  "github.check_suite",
  "github.workflow_run",
  "github.check_run",
  "github.pull_request",
]);

export function isGitHubWaitSignalSource(source: string): boolean {
  return GITHUB_WAIT_SIGNAL_SOURCES.has(source);
}

export function buildWaitCiKey(repoFullName: string, prNumber: number): string {
  return `github:wait_ci:${repoFullName.toLowerCase()}#${String(prNumber)}`;
}

/**
 * Pure, zero-I/O check determining whether an inbound event (GitHub webhook or fallback poll)
 * is relevant to a suspended `github.wait_ci` step attempt.
 */
export function matchesWaitCiEvent(
  event: NormalizedIntegrationEvent,
  waitInput: JsonObject,
): boolean {
  const target = parseWaitTarget(waitInput);
  if (target === undefined) return false;

  if (event.type === GITHUB_WAIT_CI_POLL_EVENT) {
    return matchesPollEvent(event.payload, target);
  }

  const eventRepo = readEventRepo(event.payload);
  if (eventRepo === undefined || eventRepo.toLowerCase() !== target.repoLower) {
    return false;
  }

  if (event.type === "github.pull_request_synchronized" || event.type === "github.pull_request") {
    return matchesPullRequestSynchronize(event.type, event.payload, target.prNumber);
  }

  const checkContainer = checkContainerForEventType(event.type);
  if (checkContainer !== undefined) {
    return matchesCheckObjectEvent(event.payload, checkContainer, target.headSha, target.prNumber);
  }

  return false;
}

interface ParsedWaitTarget {
  readonly repoLower: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly waitKey: string;
}

function parseWaitTarget(waitInput: JsonObject): ParsedWaitTarget | undefined {
  const repoRaw = readStringField(waitInput, "repo");
  const parsedRepo = repoRaw === undefined ? undefined : parseGitHubRepo(repoRaw);
  const prNumber = parsePositivePrNumber(waitInput["pr_number"]);
  const headSha = readStringField(waitInput, "head_sha");
  if (parsedRepo === undefined || prNumber === undefined || headSha === undefined) {
    return undefined;
  }
  return {
    repoLower: parsedRepo.fullName.toLowerCase(),
    prNumber,
    headSha,
    waitKey: buildWaitCiKey(parsedRepo.fullName, prNumber),
  };
}

function matchesPollEvent(payload: JsonObject, target: ParsedWaitTarget): boolean {
  const payloadWaitKey = payload["waitKey"];
  if (typeof payloadWaitKey === "string") {
    return payloadWaitKey === target.waitKey;
  }
  const payloadRepo = readStringField(payload, "repo");
  const payloadPr = parsePositivePrNumber(payload["pr_number"]);
  return (
    payloadRepo !== undefined &&
    payloadRepo.toLowerCase() === target.repoLower &&
    payloadPr === target.prNumber
  );
}

function matchesPullRequestSynchronize(
  eventType: string,
  payload: JsonObject,
  prNumber: number,
): boolean {
  if (eventType === "github.pull_request" && readStringField(payload, "action") !== "synchronize") {
    return false;
  }
  const pr = readRecordField(payload, "pull_request");
  const eventPrNumber = pr === undefined ? undefined : parsePositivePrNumber(pr["number"]);
  return eventPrNumber === prNumber;
}

function checkContainerForEventType(
  eventType: string,
): "check_suite" | "workflow_run" | "check_run" | undefined {
  if (eventType === "github.check_suite") return "check_suite";
  if (eventType === "github.workflow_run") return "workflow_run";
  if (eventType === "github.check_run") return "check_run";
  return undefined;
}

function matchesCheckObjectEvent(
  payload: JsonObject,
  containerKey: "check_suite" | "workflow_run" | "check_run",
  expectedHeadSha: string,
  prNumber: number,
): boolean {
  const action = readStringField(payload, "action");
  if (action !== undefined && action !== "completed") {
    return false;
  }
  const container = readRecordField(payload, containerKey);
  if (container === undefined) return false;
  const headSha = readStringField(container, "head_sha");
  if (headSha === expectedHeadSha) return true;
  const pullRequests = container["pull_requests"];
  if (Array.isArray(pullRequests)) {
    for (const candidate of pullRequests) {
      if (isJsonRecord(candidate) && parsePositivePrNumber(candidate["number"]) === prNumber) {
        return true;
      }
    }
  }
  return false;
}

function readEventRepo(payload: JsonObject): string | undefined {
  const repoObj = readRecordField(payload, "repository");
  const fullName = repoObj === undefined ? undefined : readStringField(repoObj, "full_name");
  if (fullName !== undefined) return fullName;
  return readStringField(payload, "repo");
}

function readStringField(record: JsonObject, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readRecordField(record: JsonObject, key: string): JsonObject | undefined {
  const value = record[key];
  return isJsonRecord(value) ? value : undefined;
}

function isJsonRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
