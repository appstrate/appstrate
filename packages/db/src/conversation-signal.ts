// SPDX-License-Identifier: Apache-2.0

/**
 * Realtime change signal for chat sessions.
 *
 * Publishes a `chat_session_update` NOTIFY whenever a session row changes so
 * the platform's single SSE fan-out (apps/api/src/services/realtime.ts) pushes
 * it to the owner's connected clients — the conversation list refetches instead
 * of polling, and read-state syncs across devices instantly.
 *
 * Signal-only payload (owner identity for fan-out filtering, no session data):
 * consumers refetch the list, keeping the DTO single-sourced in the chat module.
 * A lost signal only delays freshness until the UI's slow safety-net refetch.
 */

import { sql } from "drizzle-orm";
import { db, type Db } from "./client.ts";
import { logger } from "./logger.ts";

/** Signal in the transaction `tx` that writes the row: sent at its commit, dropped by its rollback. */
export async function notifySessionUpdateIn(
  tx: Pick<Db, "execute">,
  sessionId: string,
  orgId: string,
  userId: string,
): Promise<void> {
  const payload = JSON.stringify({ session_id: sessionId, org_id: orgId, user_id: userId });
  await tx.execute(sql`SELECT pg_notify('chat_session_update', ${payload})`);
}

/**
 * Signal a write already committed. Returns no promise, and a failure never fails that write: a
 * signal lost to a process exit delays a refetch, and no data depends on it.
 */
export function notifySessionUpdate(sessionId: string, orgId: string, userId: string): void {
  void notifySessionUpdateIn(db, sessionId, orgId, userId).catch((err: unknown) => {
    logger.warn("chat_session_update notify failed", { sessionId, error: String(err) });
  });
}
