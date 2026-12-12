import type { CompiledTriggerConfig, TriggerFilter } from "../../../config/index.js";
import { FEISHU_MENTION_EVENT_ID } from "./contracts.js";
import type { NormalizedFeishuMention } from "./events.js";

type MatchedTriggerDefinition = Pick<CompiledTriggerConfig, "name" | "on" | "filters">;

/**
 * Selects the `feishu.mention` triggers a mention satisfies. The semantics follow
 * `discord.mention`: `from_users` must be set (`*` allows everyone), `channels` narrows to chat
 * IDs, and `pattern` / `contains` require the text after the mention to start with a marker.
 */
export function matchFeishuTriggers<T extends MatchedTriggerDefinition>(
  triggers: readonly T[],
  event: NormalizedFeishuMention,
  connectionId: string | null,
): T[] {
  return triggers.filter(
    (trigger) =>
      trigger.on === FEISHU_MENTION_EVENT_ID && matchesFilter(event, trigger.filters, connectionId),
  );
}

function matchesFilter(
  event: NormalizedFeishuMention,
  filter: TriggerFilter | undefined,
  connectionId: string | null,
): boolean {
  if (filter === undefined) return false;
  if (filter.connectionId !== undefined && filter.connectionId !== connectionId) return false;

  const pattern = readPattern(filter);
  if (pattern !== undefined && !startsWithMarker(event.text, pattern)) return false;

  const fromUsers = filter.from_users;
  if (fromUsers === undefined || fromUsers.length === 0) return false;
  if (
    !fromUsers.includes("*") &&
    !fromUsers.includes(event.sender.openId) &&
    (event.sender.userId === null || !fromUsers.includes(event.sender.userId))
  ) {
    return false;
  }

  const channels = filter.channels;
  if (channels !== undefined && channels.length > 0 && !channels.includes(event.chatId)) {
    return false;
  }
  return true;
}

/** The text handed to invocation parsing: the mention text without a leading pattern marker. */
export function readFeishuInvocationMessage(
  event: NormalizedFeishuMention,
  filter: TriggerFilter | undefined,
): string {
  const marker = filter === undefined ? undefined : readPattern(filter);
  if (marker === undefined || marker.includes("=") || !startsWithMarker(event.text, marker)) {
    return event.text;
  }
  return event.text.slice(marker.length).trimStart();
}

function readPattern(filter: TriggerFilter): string | undefined {
  const value = filter.pattern ?? filter.contains;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function startsWithMarker(text: string, marker: string): boolean {
  if (!text.startsWith(marker)) return false;
  const next = text.at(marker.length);
  return next === undefined || /\s/u.test(next);
}
