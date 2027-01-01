import type { ProviderEventAcceptance } from "../../../../db/types.js";
import { logProviderEventIntake } from "../../../audit.js";
import type { ProviderEventDropReasonCode } from "../../../drop-reason.js";
import { reportFailure } from "../../../../failures/index.js";
import type { TriggerHandler, TriggerSourceControls } from "../../../index.js";
import {
  normalizeSlackEvent,
  readSlackAgentSessionStopped,
  SlackEventCallbackSchema,
  type SlackAgentSessionStoppedEvent,
} from "../../events.js";
import { slackStopReason } from "../../stop.js";

export interface SlackEventIntakeOptions {
  appId: string;
  accept(input: {
    teamId: string;
    deliveryId: string;
    signatureHash: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
    dropReason?: ProviderEventDropReasonCode;
  }): Promise<ProviderEventAcceptance>;
}

export class SlackEventIntakeValidationError extends Error {
  override name = "SlackEventIntakeValidationError";
}

/** Transport-blind durable handoff for Slack Events API callbacks. */
export async function intakeSlackEvent(
  payload: unknown,
  signatureHash: string,
  handlers: ReadonlySet<TriggerHandler>,
  options: SlackEventIntakeOptions,
  controls?: TriggerSourceControls,
): Promise<void> {
  const callback = SlackEventCallbackSchema.safeParse(payload);
  if (!callback.success) throw new SlackEventIntakeValidationError();
  if (callback.data.api_app_id !== options.appId) {
    throw new SlackEventIntakeValidationError();
  }
  const stopped = readSlackAgentSessionStopped(callback.data);
  if (stopped !== undefined) {
    await stopSlackThreadRuns(stopped, controls);
    return;
  }
  const normalizedEvent = normalizeSlackEvent(callback.data);
  if (normalizedEvent === undefined) return;

  const deliveryId = `slack-${normalizedEvent.id}`;
  const acceptance = await options.accept({
    teamId: normalizedEvent.teamId,
    deliveryId,
    signatureHash,
    source: "slack.mention",
    payload: normalizedEvent,
    receivedAt: new Date(normalizedEvent.eventTime * 1_000),
    ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" } : {}),
  });
  logProviderEventIntake({
    provider: "slack",
    source: "slack.mention",
    deliveryId,
    resourceId: normalizedEvent.teamId,
    acceptance,
  });
  const events = acceptance.status === "accepted" ? acceptance.events : [];
  await Promise.all(
    events.flatMap((acceptedEvent) => Array.from(handlers, (handler) => handler(acceptedEvent))),
  );
}

/**
 * Slack's stop button is a control, not a trigger, so it never becomes a durable event. A run
 * that is not found, or a Hub without daemons, has nothing to stop.
 */
async function stopSlackThreadRuns(
  event: SlackAgentSessionStoppedEvent,
  controls: TriggerSourceControls | undefined,
): Promise<void> {
  if (controls === undefined) return;
  try {
    await controls.stopRunsForOutput(
      {
        provider: "slack",
        teamId: event.teamId,
        channelId: event.channelId,
        threadTs: event.threadTs,
      },
      slackStopReason(event.userId),
    );
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.agent_session.stop", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: event.teamId, channelId: event.channelId } },
    );
  }
}
