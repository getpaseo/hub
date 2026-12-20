const SLACK_STOP_REASON_PREFIX = "Stopped from Slack";

/** The failure reason Hub records when a person presses Slack's stop button. */
export function slackStopReason(userId: string | null): string {
  return userId === null ? SLACK_STOP_REASON_PREFIX : `${SLACK_STOP_REASON_PREFIX} by ${userId}`;
}

export function isSlackStopReason(reason: string): boolean {
  return reason.startsWith(SLACK_STOP_REASON_PREFIX);
}
