// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";

/** The run that opened the conversation of `run`, whose id is the conversation's. */
export const conversationKey = (run: Pick<EnrichedRun, "id" | "conversation_id">): string =>
  run.conversation_id ?? run.id;

/** Whether a conversation of the chat may start from `run`: not once its question has its answer. */
export const mayDiscuss = (run: Pick<EnrichedRun, "can_message" | "answered">): boolean =>
  !!run.can_message && !run.answered;
