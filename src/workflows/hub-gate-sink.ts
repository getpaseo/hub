import type { GateSink, WorkflowGateRecord } from "@getpaseo/workflows";
import type { Logger } from "pino";
import { logger as defaultLogger } from "../logger.js";

export interface HubGateSinkOptions {
  readonly logger?: Pick<Logger, "info" | "warn" | "error">;
  readonly onOpened?: (gate: WorkflowGateRecord) => Promise<void> | void;
  readonly onResolved?: (gate: WorkflowGateRecord) => Promise<void> | void;
  readonly onExpired?: (gate: WorkflowGateRecord) => Promise<void> | void;
}

/**
 * Hub implementation of `@getpaseo/workflows`'s `GateSink`.
 * Gate persistence lives in `workflow_gates` via `HubWorkflowStore`; this sink records
 * structured lifecycle logs and notifies optional subscribers (full Open Gates UI is Slice 3).
 */
export class HubGateSink implements GateSink {
  private readonly logger: Pick<Logger, "info" | "warn" | "error">;

  constructor(private readonly options: HubGateSinkOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
  }

  async onGateOpened(gate: WorkflowGateRecord): Promise<void> {
    this.logger.info(
      {
        component: "workflows",
        gateId: gate.id,
        runId: gate.runId,
        workflowId: gate.workflowId,
        stepId: gate.stepId,
        title: gate.title,
      },
      "workflow gate opened",
    );
    await this.options.onOpened?.(gate);
  }

  async onGateResolved(gate: WorkflowGateRecord): Promise<void> {
    this.logger.info(
      {
        component: "workflows",
        gateId: gate.id,
        runId: gate.runId,
        workflowId: gate.workflowId,
        stepId: gate.stepId,
        choice: gate.resolution?.choice,
        actor: gate.resolution?.actor,
      },
      "workflow gate resolved",
    );
    await this.options.onResolved?.(gate);
  }

  async onGateExpired(gate: WorkflowGateRecord): Promise<void> {
    this.logger.info(
      {
        component: "workflows",
        gateId: gate.id,
        runId: gate.runId,
        workflowId: gate.workflowId,
        stepId: gate.stepId,
      },
      "workflow gate expired",
    );
    await this.options.onExpired?.(gate);
  }
}
