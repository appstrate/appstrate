// SPDX-License-Identifier: Apache-2.0

import type { TranscriptStatus } from "@appstrate/ui/transcript/use-transcript";

/**
 * What a conversation's page shows: `missing` once either read says the server holds no such
 * conversation (its row, its transcript a 404), `loading` while either is read, else `thread`
 * (a failed read included: the thread shows what it holds). A conversation not persisted yet is
 * known-empty: its thread at once.
 */
export function conversationGate({
  persisted,
  row,
  transcript,
}: {
  persisted: boolean;
  row: "pending" | "missing" | "read";
  transcript: TranscriptStatus;
}): "loading" | "missing" | "error" | "thread" {
  if (!persisted) return "thread";
  if (row === "missing" || transcript === "missing") return "missing";
  if (transcript === "error") return "error";
  if (row === "pending" || transcript === "loading") return "loading";
  return "thread";
}
