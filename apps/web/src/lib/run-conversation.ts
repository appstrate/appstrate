// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import type { ConversationSummary, EnrichedRun } from "@appstrate/shared-types";
import { describeRunCounts } from "./sub-runs";

/** What a listed line says of the conversation it stands for; a run read without it has none. */
export type ConversationLine = Partial<Pick<EnrichedRun, "conversation">>;

/** The run that opened the conversation of `run`, whose id is the conversation's. */
export const conversationKey = (run: Pick<EnrichedRun, "id" | "conversation_id">): string =>
  run.conversation_id ?? run.id;

/** The conversation a line stands for; none while its run is the only message. */
export const heldConversation = ({
  conversation,
}: ConversationLine & Pick<EnrichedRun, "id">): ConversationSummary | null =>
  conversation && conversation.total > 1 ? conversation : null;

/** A line is unread as long as one message it stands for is. */
export const isLineUnread = (run: ConversationLine & Pick<EnrichedRun, "unread">): boolean =>
  run.conversation?.unread ?? run.unread;

/** What a line says of its conversation: `describeRunCounts` over its messages. */
export const describeMessages = (conversation: ConversationSummary, t: TFunction) =>
  describeRunCounts(
    conversation,
    t("runs.messages", { ns: "agents", count: conversation.total }),
    t,
  );
