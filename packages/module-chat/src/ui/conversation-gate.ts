// SPDX-License-Identifier: Apache-2.0

import type { TranscriptStatus } from "@appstrate/ui/transcript/use-transcript";

/**
 * What a conversation's page shows, as the run Journal does:
 * - `missing` once either read says the server holds no such conversation (its row, its
 *   transcript a 404, its stream a 404 once it is gone);
 * - `error` while its transcript could not be read and nothing of it is held (a retry included):
 *   an empty thread would read as a conversation without messages;
 * - `loading` while either is read;
 * - else `thread`. A failure once entries are held keeps the thread (its drafts, its messages on
 *   their way): the thread says the failure above them, with a retry.
 * A conversation not persisted at mount is known-empty: its thread at once, never the loading or
 * the error screen (a read failing once its first send created it is said above the thread).
 * Once its first send is accepted (`created`) the server holds it, so its transcript answering 404
 * means it was deleted since: `missing`, and no composer, which would create a new one under the
 * same id. Before that acceptance, whatever the readers say, it is the thread.
 */
export function conversationGate({
  persisted,
  created,
  row,
  transcript,
  entries,
}: {
  persisted: boolean;
  /** Not persisted at mount, and its first send was accepted. */
  created: boolean;
  row: "pending" | "missing" | "read";
  transcript: TranscriptStatus;
  /** Entries of its transcript held. */
  entries: number;
}): "loading" | "missing" | "error" | "thread" {
  if (!persisted) return created && transcript === "missing" ? "missing" : "thread";
  if (row === "missing" || transcript === "missing") return "missing";
  if (transcript === "error" && entries === 0) return "error";
  if (row === "pending" || transcript === "loading") return "loading";
  return "thread";
}
