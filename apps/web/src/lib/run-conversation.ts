// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ConversationSummary, EnrichedRun } from "@appstrate/shared-types";
import { describeRunCounts } from "./sub-runs";

/** What a listed line says of the conversation it stands for; a run read without it has none. */
export type ConversationLine = Partial<Pick<EnrichedRun, "conversation">>;

/** The run that opened the conversation of `run`, whose id is the conversation's. */
export const conversationKey = (run: Pick<EnrichedRun, "id" | "conversation_id">): string =>
  run.conversation_id ?? run.id;

/**
 * A listed run in a conversation: its line stands for the conversation, opens its page
 * (`useRunLineLink`) and unfolds nothing, from the first message on.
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

/** The conversation whose messages a line counts; none while its run is the only one. */
export const heldConversation = ({
  conversation,
}: ConversationLine & Pick<EnrichedRun, "id">): ConversationSummary | null =>
  conversation && conversation.total > 1 ? conversation : null;

export const isLineUnread = (run: ConversationLine & Pick<EnrichedRun, "unread">): boolean =>
  run.conversation?.unread ?? run.unread;

export const describeMessages = (conversation: ConversationSummary, t: TFunction) =>
  describeRunCounts(
    conversation,
    t("runs.messages", { ns: "agents", count: conversation.total }),
    t,
  );
