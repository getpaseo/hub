import type { AgentExecutionRecord, Database } from "../db/types.js";
import type { EntitlementsService } from "../entitlements/service.js";
import type { ExecutionAuthority } from "../execution-authority/index.js";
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
  const { handler: v1Handler, engine } = createDurableWorkflowHandler(
    buildV1EngineOptions(options),
  );
  const v2Engine = new WorkflowV2Engine(buildV2EngineOptions(options));

  const handler: TriggerHandler = async (event) => {
    if (options.database !== null) {
      if (event.signalOnly === true) {
        const enqueued = await v2Engine.enqueueSignalFromProviderEvent(event);
        if (enqueued) {
          await options.database.markProviderEventWaitSignal(event.providerEventReceiptId);
        } else {
          await options.database.markProviderEventDropped(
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
        return v2Engine.handleTriggerEvent(event, workflowIr);
      }
    }
    return v1Handler(event);
  };

  return { handler, engine, v2Engine };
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
