// SPDX-License-Identifier: Apache-2.0

import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { notifySessionUpdate } from "./conversation-signal.ts";
import { chatSessions, chatSessionSpaces } from "./schema/index.ts";

/**
 * The touched set T of the outer `chat_sessions` row, as `(space_id, touched_at)` rows: its
 * origin space (first), then each `chat_session_spaces` row by touch time. The one
 * definition behind the list filter, the visibility rule and the DTO's `space_ids`.
 */
export const touchedSpaces = sql`(
  SELECT ${chatSessions.spaceId} AS space_id, '-infinity'::timestamptz AS touched_at
    WHERE ${chatSessions.spaceId} IS NOT NULL
  UNION ALL
  SELECT ${chatSessionSpaces.spaceId}, ${chatSessionSpaces.createdAt}
    FROM ${chatSessionSpaces} WHERE ${chatSessionSpaces.sessionId} = ${chatSessions.id}
)`;

/**
 * The outer `chat_sessions` row is a conversation with the assistant, not one with an agent. What
 * opens a conversation carries it, and an agent conversation answers there as an id that does not
 * exist; what follows such a read does not repeat it. The chat's list, its read of one conversation,
 * renaming and removing alone take both kinds.
 */
export const withAssistant: SQL = isNull(chatSessions.exchangeId);

/** The conversation `id` of `orgId` with the assistant: what opens one by its id takes it. */
export const assistantConversation = (orgId: string, id: string): SQL =>
  and(eq(chatSessions.id, id), eq(chatSessions.orgId, orgId), withAssistant)!;

/**
 * A conversation is visible while every space of its touched set is readable: none outside
 * `readable`. One predicate for the open, the list and the turn, so none can drift from the
 * others; the runs that are its messages follow it too (`apps/api/src/lib/run-visibility.ts`).
 */
export function sessionVisible(readable: readonly string[]): SQL {
  const unreadable =
    readable.length === 0
      ? sql`true`
      : sql`touched.space_id NOT IN (${sql.join(
          readable.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  return sql`NOT EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched WHERE ${unreadable})`;
}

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
    .where(assistantConversation(orgId, sessionId))
    .limit(1);
  if (session) await touchSessionSpaces({ id: sessionId, orgId, ...session }, spaceIds);
}
