import type {
  JsonObject as WorkflowJsonObject,
  JsonValue as WorkflowJsonValue,
} from "@getpaseo/workflows/ir";
import type { JsonValue as HubJsonValue } from "../config/compiler.js";

/** Converts an arbitrary runtime value into `@getpaseo/workflows` `JsonValue` via structural validation. */
export function toWorkflowJsonValue(value: unknown): WorkflowJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toWorkflowJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, WorkflowJsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = toWorkflowJsonValue(entry);
      }
    }
    return out;
  }
  return null;
}

/** Converts an object-like value into a `@getpaseo/workflows` `JsonObject`. */
export function toWorkflowJsonObject(value: unknown): WorkflowJsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, WorkflowJsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      out[key] = toWorkflowJsonValue(entry);
    }
  }
  return out;
}

/** Converts an arbitrary runtime value into Hub's mutable `JsonValue`. */
export function toHubJsonValue(value: unknown): HubJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toHubJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, HubJsonValue> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        out[key] = toHubJsonValue(entry);
      }
    }
    return out;
  }
  return null;
}

/** Converts a record into Hub's mutable `Record<string, HubJsonValue>`. */
export function toHubJsonRecord(value: unknown): Record<string, HubJsonValue> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, HubJsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      out[key] = toHubJsonValue(entry);
    }
  }
  return out;
}
