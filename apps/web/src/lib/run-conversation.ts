// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { describeRunCounts } from "./sub-runs";

/** What a listed line says of the conversation it stands for; a run read without it has none. */
export type ConversationLine = Partial<Pick<EnrichedRun, "conversation">>;

/** The run that opened the conversation of `run`, whose id is the conversation's. */
export const conversationKey = (run: Pick<EnrichedRun, "id" | "conversation_id">): string =>
  run.conversation_id ?? run.id;

/** Whether a conversation of the chat may start from `run`: not once its question has its answer. */
export const mayDiscuss = (run: Pick<EnrichedRun, "can_message" | "answered">): boolean =>
  !!run.can_message && !run.answered;

/**
 * A listed run in a conversation: its line stands for the conversation and unfolds nothing, from the
 * first message on.
 */
export const isConversationLine = (run: ConversationLine & Pick<EnrichedRun, "id">): boolean =>
  run.conversation != null;

/**
 * What a list knows a row by. A line keeps it when a new message takes the line. A sub-run is apart:
 * it may open a conversation that has its own line.
 */
export const runRowKey = (
  row:
    | { kind: "line"; run: Parameters<typeof conversationKey>[0] }
    | { kind: "sub"; run: Pick<EnrichedRun, "id"> },
): string => (row.kind === "line" ? conversationKey(row.run) : `sub:${row.run.id}`);

export const isLineUnread = (run: ConversationLine & Pick<EnrichedRun, "unread">): boolean =>
  run.conversation?.unread ?? run.unread;

/** What a line says of the exchange it stands for; nothing while its run is the only one. */
export const describeExchange = (
  { conversation }: ConversationLine & Pick<EnrichedRun, "id">,
  t: TFunction,
) => {
  if (!conversation || conversation.total < 2) return null;
  const whole = t("run.tree.runs", { ns: "agents", count: conversation.total });
  return { counts: conversation, words: describeRunCounts(conversation, whole, t) };
};
