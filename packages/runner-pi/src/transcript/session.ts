// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/** The Pi session of a turn: its id, and the session rebuilt from a projected history. */

import type { Message } from "../pi-sdk.ts";
import type { TranscriptHistory } from "./history.ts";

/**
 * Pi forwards the session id to the provider, as its prompt-cache key or as a header that routes
 * the turns of one conversation to the same cache: stable across the turns of `conversationId` (a
 * chat's, a chain of runs'), hashed (a chat's id is client-chosen) and org-scoped.
 */
export function piSessionId(orgId: string, conversationId: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(`${orgId}:${conversationId}`)
    .digest("hex")
    .slice(0, 32);
}

interface SessionManagerLike {
  appendMessage(message: Message): string;
  appendCompaction(summary: string, firstKeptEntryId: string | null, tokensBefore: number): string;
  getEntry(id: string): { timestamp: string } | undefined;
}

interface SessionManagerFactory<T extends SessionManagerLike> {
  inMemory(cwd?: string, options?: { id?: string }): T;
}

/**
 * The disposable Pi session of a projected history, and the transcript entry each Pi entry it
 * appended comes from. Pi draws an id when none is given. A summary goes right after the first kept
 * message; Pi ignores an assistant stamped at or before its summary entry, so what follows is
 * restamped past it.
 */
export function reconstructPiSession<T extends SessionManagerLike>(
  SessionManager: SessionManagerFactory<T>,
  turn: Pick<TranscriptHistory, "history" | "origins" | "summary">,
  { cwd, id }: { cwd: string; id?: string },
): { session: T; origins: Map<string, string> } {
  const session = SessionManager.inMemory(cwd, id === undefined ? undefined : { id });
  const origins = new Map<string, string>();
  const append = (message: Message, index: number) => {
    origins.set(session.appendMessage(message), turn.origins[index]!);
  };
  if (!turn.summary) {
    turn.history.forEach(append);
    return { session, origins };
  }
  const [first, ...rest] = turn.history;
  const firstKeptId = first ? session.appendMessage(first) : undefined;
  if (firstKeptId) origins.set(firstKeptId, turn.origins[0]!);
  const compactionId = session.appendCompaction(
    turn.summary.text,
    firstKeptId ?? null,
    turn.summary.tokensBefore,
  );
  const summarizedAt = Date.parse(session.getEntry(compactionId)!.timestamp);
  // One stamp for all of them: later ones would run ahead of a summary Pi makes during the turn.
  rest.forEach((message, index) => append({ ...message, timestamp: summarizedAt + 1 }, index + 1));
  return { session, origins };
}
