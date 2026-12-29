// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runReference } from "./run-title";
import { describeRunCounts } from "./sub-runs";

/** What a listed line says of the conversation it stands for; a run read without it has none. */
export type ConversationLine = Partial<Pick<EnrichedRun, "conversation">>;

/** The run that opened the conversation of `run`, whose id is the conversation's. */
export const conversationKey = (run: Pick<EnrichedRun, "id" | "conversation_id">): string =>
  run.conversation_id ?? run.id;

/** A listed run in a conversation: its line stands for the conversation and unfolds nothing. */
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

/** What a conversation is called: its name, else its agent and the run listed for it. */
export const conversationName = (
  run: ConversationLine & Parameters<typeof runReference>[1],
  agentName: string,
): string => run.conversation?.title ?? runReference(agentName, run);

/** What a line says of the exchange it stands for; nothing when the reader reads one run of it. */
export const describeExchange = (
  { conversation }: ConversationLine & Pick<EnrichedRun, "id">,
  t: TFunction,
) => {
  if (!conversation || conversation.total < 2) return null;
  const whole = t("run.tree.runs", { ns: "agents", count: conversation.total });
  return { counts: conversation, words: describeRunCounts(conversation, whole, t) };
};
