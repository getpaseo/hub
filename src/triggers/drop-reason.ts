export const PROVIDER_EVENT_DROP_REASON_CODES = [
  "no_project_route",
  "no_trigger_for_source",
  "trigger_filters_rejected",
  "configuration_unavailable",
] as const;

export type ProviderEventDropReasonCode = (typeof PROVIDER_EVENT_DROP_REASON_CODES)[number];

/**
 * Terminal marker recorded on receipts that only woke a suspended `version: 2` workflow wait
 * (creating no `trigger_runs` row). Intentionally excluded from `PROVIDER_EVENT_DROP_REASON_CODES`
 * so Activity's unmatched-events view does not list handled wait signals, while `ReceiptRetention`
 * reaps them on the normal retention schedule.
 */
export const WORKFLOW_V2_WAIT_SIGNAL_RECEIPT_REASON = "workflow_v2_wait_signal";
