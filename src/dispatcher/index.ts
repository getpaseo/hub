import type { AgentExecutionRecord, Database, DurableProviderEvent } from "../db/types.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import type { TriggerHandler, TriggerProvider } from "../triggers/index.js";
import {
  createDurableWorkflowHandler,
  DurableWorkflowEngine,
  type DurableWorkflowEngineOptions,
} from "../workflows/engine.js";
import type { HubWorkflowIntegration } from "../workflows/integration-contract.js";
import { WorkflowV2Engine, type WorkflowV2EngineOptions } from "../workflows/v2-engine.js";
import type { LaunchMachineIntent } from "./launch-machine-intent.js";

export { buildLaunchMachineIntent, type LaunchMachineIntent } from "./launch-machine-intent.js";

const MAX_TRACKED_V2_RECEIPTS = 5_000;

export interface DispatcherOptions {
  database: Database | null;
  /** Required end to end so the executions meter can never be silently skipped. */
  entitlements: EntitlementsService | null;
  providers?: readonly TriggerProvider[];
  executionAuthority?: ExecutionAuthority;
  integrations?: readonly HubWorkflowIntegration[];
  dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  dispatchableDaemonIds?: DurableWorkflowEngineOptions["dispatchableDaemonIds"];
  validateLaunchMachineIntent?: DurableWorkflowEngineOptions["validateLaunchMachineIntent"];
  configurationRevisionId?: string;
  leaseMs?: number;
  workerIntervalMs?: number;
  integrationPollIntervalMs?: number;
  now?: () => Date;
  onWorkflowDeadlineExceeded?: DurableWorkflowEngineOptions["onWorkflowDeadlineExceeded"];
  onCancelExecution?: (execution: AgentExecutionRecord, reason: string) => Promise<void>;
  onReleaseAuthority?: (executionId: string) => Promise<void>;
  onWorkflowRunAccepted?: DurableWorkflowEngineOptions["onWorkflowRunAccepted"];
  onWorkflowRunStarted?: DurableWorkflowEngineOptions["onWorkflowRunStarted"];
  onWorkflowRunTerminal?: DurableWorkflowEngineOptions["onWorkflowRunTerminal"];
}

export function createDispatcher(options: DispatcherOptions): TriggerHandler {
  const { handler, engine, v2Engine } = createDispatcherWithEngine(options);
  engine.start();
  v2Engine.start();
  return handler;
}

export function createDispatcherWithEngine(options: DispatcherOptions): {
  handler: TriggerHandler;
  engine: DurableWorkflowEngine;
  v2Engine: WorkflowV2Engine;
} {
  const receiptGuard = createV2ReceiptGuard(options.database);
  const v1Database =
    options.database === null ? null : wrapV1DatabaseReceiptDrops(options.database, receiptGuard);
  const { handler: v1Handler, engine } = createDurableWorkflowHandler(
    buildV1EngineOptions({ ...options, database: v1Database }),
  );
  const v2Engine = new WorkflowV2Engine(buildV2EngineOptions(options));

  const enqueueSignalOnce = (event: DurableProviderEvent): Promise<boolean> =>
    receiptGuard.runSignalOnce(event.providerEventReceiptId, async () => {
      const enqueued = await v2Engine.enqueueSignalFromProviderEvent(event);
      if (enqueued) {
        await receiptGuard.markHandledByV2(event.providerEventReceiptId);
      }
      return enqueued;
    });

  const handler: TriggerHandler = async (event) => {
    if (options.database !== null) {
      if (event.signalOnly === true) {
        const enqueued = await enqueueSignalOnce(event);
        if (!enqueued) {
          await receiptGuard.markDroppedFromV2(
            event.providerEventReceiptId,
            "no_trigger_for_source",
          );
        }
        return { providerEventReceiptId: event.providerEventReceiptId };
      }
      const revision = await options.database.findProjectConfigurationRevision(
        event.projectId,
        event.configurationRevisionId,
      );
      const workflowIr = revision?.workflowIr;
      if (workflowIr !== null && workflowIr !== undefined) {
        return receiptGuard.trackInFlight(event.providerEventReceiptId, () =>
          v2Engine.handleTriggerEvent(event, workflowIr, {
            enqueueSignal: () => enqueueSignalOnce(event),
            onReceiptHandled: (receiptId) => receiptGuard.markHandledByV2(receiptId),
            onReceiptDropped: (receiptId, reason) =>
              receiptGuard.markDroppedFromV2(receiptId, reason),
          }),
        );
      }
      if (v2Engine.acceptsSignalSource(event.source)) {
        await enqueueSignalOnce(event);
      }
    }
    return v1Handler(event);
  };

  return { handler, engine, v2Engine };
}

interface V2ReceiptGuard {
  trackInFlight<T>(receiptId: string, operation: () => Promise<T>): Promise<T>;
  runSignalOnce(receiptId: string, operation: () => Promise<boolean>): Promise<boolean>;
  markHandledByV2(receiptId: string): Promise<void>;
  markDroppedFromV2(receiptId: string, reason: ProviderEventDropReasonCode): Promise<void>;
  markDroppedIfUnhandled(receiptId: string, reason: ProviderEventDropReasonCode): Promise<void>;
}

/**
 * Coordinates receipt drop marking across concurrent v1/v2 route fan-out for a shared webhook
 * receipt without modifying v1 engine semantics. Ensures v1 never overwrites `dropped_reason`
 * on a receipt that started or woke a `version: 2` workflow.
 */
function createV2ReceiptGuard(database: Database | null): V2ReceiptGuard {
  const handledByV2 = new Set<string>();
  const inFlightByReceipt = new Map<string, Set<Promise<unknown>>>();
  const signalDispatchByReceipt = new Map<string, Promise<boolean>>();

  const recordHandled = (receiptId: string): void => {
    if (handledByV2.has(receiptId)) return;
    if (handledByV2.size >= MAX_TRACKED_V2_RECEIPTS) {
      const oldest = handledByV2.values().next().value;
      if (oldest !== undefined) handledByV2.delete(oldest);
    }
    handledByV2.add(receiptId);
  };

  const trackInFlight = async <T>(receiptId: string, operation: () => Promise<T>): Promise<T> => {
    const promise = operation();
    let active = inFlightByReceipt.get(receiptId);
    if (active === undefined) {
      active = new Set();
      inFlightByReceipt.set(receiptId, active);
    }
    active.add(promise);
    try {
      return await promise;
    } finally {
      active.delete(promise);
      if (active.size === 0) {
        inFlightByReceipt.delete(receiptId);
      }
    }
  };

  const runSignalOnce = (
    receiptId: string,
    operation: () => Promise<boolean>,
  ): Promise<boolean> => {
    const existing = signalDispatchByReceipt.get(receiptId);
    if (existing !== undefined) return existing;
    const pending = trackInFlight(receiptId, operation).finally(() => {
      if (signalDispatchByReceipt.get(receiptId) === pending) {
        signalDispatchByReceipt.delete(receiptId);
      }
    });
    signalDispatchByReceipt.set(receiptId, pending);
    return pending;
  };

  const markHandledByV2 = async (receiptId: string): Promise<void> => {
    recordHandled(receiptId);
    if (database !== null) {
      await database.clearProviderEventDropped(receiptId);
    }
  };

  const markDroppedFromV2 = async (
    receiptId: string,
    reason: ProviderEventDropReasonCode,
  ): Promise<void> => {
    if (handledByV2.has(receiptId) || database === null) {
      return;
    }
    await database.markProviderEventDropped(receiptId, reason);
  };

  const markDroppedIfUnhandled = async (
    receiptId: string,
    reason: ProviderEventDropReasonCode,
  ): Promise<void> => {
    const inFlight = inFlightByReceipt.get(receiptId);
    if (inFlight !== undefined && inFlight.size > 0) {
      await Promise.allSettled(Array.from(inFlight));
    }
    if (handledByV2.has(receiptId) || database === null) {
      return;
    }
    await database.markProviderEventDropped(receiptId, reason);
  };

  return {
    trackInFlight,
    runSignalOnce,
    markHandledByV2,
    markDroppedFromV2,
    markDroppedIfUnhandled,
  };
}

function wrapV1DatabaseReceiptDrops(database: Database, guard: V2ReceiptGuard): Database {
  const boundMethods = new Map<PropertyKey, unknown>();
  const wrappedMarkDropped = (receiptId: string, reason: ProviderEventDropReasonCode) =>
    guard.markDroppedIfUnhandled(receiptId, reason);

  return new Proxy(database, {
    get(target, prop, receiver): unknown {
      if (prop === "markProviderEventDropped") {
        return wrappedMarkDropped;
      }
      const cached = boundMethods.get(prop);
      if (cached !== undefined) return cached;
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value === "function") {
        const bound: unknown = value.bind(target);
        boundMethods.set(prop, bound);
        return bound;
      }
      return value;
    },
  });
}

function buildV1EngineOptions(options: DispatcherOptions): DurableWorkflowEngineOptions {
  return {
    ...(options.dispatchableDaemonIds === undefined
      ? {}
      : { dispatchableDaemonIds: options.dispatchableDaemonIds }),
    database: options.database,
    entitlements: options.entitlements,
    ...(options.providers === undefined ? {} : { providers: options.providers }),
    ...(options.dispatchLaunchMachineIntent === undefined
      ? {}
      : { dispatchLaunchMachineIntent: options.dispatchLaunchMachineIntent }),
    ...(options.validateLaunchMachineIntent === undefined
      ? {}
      : { validateLaunchMachineIntent: options.validateLaunchMachineIntent }),
    ...(options.configurationRevisionId === undefined
      ? {}
      : { configurationRevisionId: options.configurationRevisionId }),
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
    ...(options.workerIntervalMs === undefined
      ? {}
      : { workerIntervalMs: options.workerIntervalMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.onWorkflowDeadlineExceeded === undefined
      ? {}
      : { onWorkflowDeadlineExceeded: options.onWorkflowDeadlineExceeded }),
    ...(options.onWorkflowRunAccepted === undefined
      ? {}
      : { onWorkflowRunAccepted: options.onWorkflowRunAccepted }),
    ...(options.onWorkflowRunStarted === undefined
      ? {}
      : { onWorkflowRunStarted: options.onWorkflowRunStarted }),
    ...(options.onWorkflowRunTerminal === undefined
      ? {}
      : { onWorkflowRunTerminal: options.onWorkflowRunTerminal }),
  };
}

function buildV2EngineOptions(options: DispatcherOptions): WorkflowV2EngineOptions {
  return {
    database: options.database,
    entitlements: options.entitlements,
    ...(options.executionAuthority === undefined
      ? {}
      : { executionAuthority: options.executionAuthority }),
    ...(options.integrations === undefined ? {} : { integrations: options.integrations }),
    ...(options.dispatchLaunchMachineIntent === undefined
      ? {}
      : { dispatchLaunchMachineIntent: options.dispatchLaunchMachineIntent }),
    ...(options.dispatchableDaemonIds === undefined
      ? {}
      : { dispatchableDaemonIds: options.dispatchableDaemonIds }),
    ...(options.validateLaunchMachineIntent === undefined
      ? {}
      : { validateLaunchMachineIntent: options.validateLaunchMachineIntent }),
    ...(options.onCancelExecution === undefined
      ? {}
      : { onCancelExecution: options.onCancelExecution }),
    ...(options.onReleaseAuthority === undefined
      ? {}
      : { onReleaseAuthority: options.onReleaseAuthority }),
    ...(options.onWorkflowRunStarted === undefined
      ? {}
      : { onWorkflowRunStarted: options.onWorkflowRunStarted }),
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
    ...(options.workerIntervalMs === undefined
      ? {}
      : { workerIntervalMs: options.workerIntervalMs }),
    ...(options.integrationPollIntervalMs === undefined
      ? {}
      : { integrationPollIntervalMs: options.integrationPollIntervalMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
}
