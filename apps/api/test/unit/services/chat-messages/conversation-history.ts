// SPDX-License-Identifier: Apache-2.0

/** The Pi messages a turn opens on, as the loop builds them from the stored conversation. */

import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  buildTranscriptHistory,
  type HistoryModel,
  type TranscriptHistory,
  type TranscriptHistoryOptions,
} from "@appstrate/runner-pi";
import {
  conversationHost,
  type ConversationHostOptions,
} from "../../../../src/services/chat-messages/history.ts";

export function buildConversationHistory(
  entries: readonly TranscriptEntry[],
  model: HistoryModel,
  {
    userText,
    byRunningModel = () => false,
    ...options
  }: Omit<TranscriptHistoryOptions, "host"> &
    Pick<ConversationHostOptions, "userText"> &
    Partial<Pick<ConversationHostOptions, "byRunningModel">>,
): TranscriptHistory {
  return buildTranscriptHistory(entries, model, {
    ...options,
    host: conversationHost(entries, {
      userText,
      byRunningModel,
      ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    }),
  });
}
