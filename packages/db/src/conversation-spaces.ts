// SPDX-License-Identifier: Apache-2.0

import { and, eq } from "drizzle-orm";
import { db } from "./client.ts";
import { notifySessionUpdate } from "./conversation-signal.ts";
import { chatSessions, chatSessionSpaces } from "./schema/index.ts";

/**
 * Record that a conversation acted in each of `spaceIds`, BEFORE the act is dispatched: it is then
 * listed and opened only while its author reaches those spaces too. Its origin space is touched
 * by definition and recorded nowhere else. One insert for all of them; the session list is told
 * once, when the record grew, so its space line refreshes.
 */
export async function touchSessionSpaces(
  session: { id: string; orgId: string; userId: string; originSpaceId: string | null },
  spaceIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(spaceIds)].filter((id) => id !== session.originSpaceId);
  if (ids.length === 0) return;
  const inserted = await db
    .insert(chatSessionSpaces)
    .values(ids.map((spaceId) => ({ sessionId: session.id, spaceId, orgId: session.orgId })))
    .onConflictDoNothing()
    .returning({ spaceId: chatSessionSpaces.spaceId });
  if (inserted.length > 0) notifySessionUpdate(session.id, session.orgId, session.userId);
}

/** {@link touchSessionSpaces} for a run a conversation launched; one deleted since records nothing. */
export async function touchLaunchingSessionSpaces(
  orgId: string,
  sessionId: string,
  spaceIds: readonly string[],
): Promise<void> {
  const [session] = await db
    .select({ userId: chatSessions.userId, originSpaceId: chatSessions.spaceId })
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId)))
    .limit(1);
  if (session) await touchSessionSpaces({ id: sessionId, orgId, ...session }, spaceIds);
}
