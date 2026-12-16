import type {
  IntegrationStepSpec,
  JsonObject,
  NormalizedIntegrationEvent,
  WorkflowIntegration,
} from "@getpaseo/workflows";

export interface HubWaitPollSpec {
  readonly defaultIntervalMs: number;
  readonly buildEvent: (input: {
    readonly attemptId: string;
    readonly waitKey: string;
    readonly waitInput: JsonObject;
    readonly now: Date;
  }) => NormalizedIntegrationEvent;
}

export interface HubIntegrationStepSpec extends IntegrationStepSpec {
  /** Pure, zero-I/O check determining whether an inbound event targets this suspended wait. */
  readonly matchesWaitEvent?: (event: NormalizedIntegrationEvent, waitInput: JsonObject) => boolean;
  /**
   * When true, `onEvent` re-reads external state rather than depending on each individual event
   * payload, so multiple queued matching signals for the same wait may be coalesced into one pass.
   */
  readonly coalesceSignals?: boolean;
  /** Optional fallback poll specification for waits that re-check external state if webhooks drop. */
  readonly waitPoll?: HubWaitPollSpec;
}

export interface HubWorkflowIntegration extends WorkflowIntegration {
  readonly steps?: Readonly<Record<string, HubIntegrationStepSpec>>;
}
