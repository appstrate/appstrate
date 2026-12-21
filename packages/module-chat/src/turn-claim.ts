// SPDX-License-Identifier: Apache-2.0

/**
 * The one turn in flight per conversation: `chat_sessions.active_stream_id` holds the running
 * turn's id from its claim to its end. A marker older than {@link STALE_MARKER_MIN_AGE_MS} belongs
 * to a turn that cannot still be running (its process died) and is reclaimed by the next claim.
 */

import { and, eq, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  chatSessions,
  type ChatSkillStatusEntry,
  type ChatTurnChoices,
} from "@appstrate/db/schema";
import { CHAT_TURN_DEADLINE_MS } from "@appstrate/core/chat-turn-metadata";
import { notifySessionUpdate } from "./realtime.ts";

/**
 * Null every `chat_sessions.active_stream_id` and return how many were set. At boot with no Redis
 * (one replica): every marker still set belongs to a turn of a process that no longer exists.
 * With Redis it must not run, another replica may hold a live turn; there a stale marker ages out
 * ({@link STALE_MARKER_MIN_AGE_MS}).
 */
export async function sweepStaleActiveStreams(): Promise<number> {
  const rows = await db
    .update(chatSessions)
    .set({ activeStreamId: null })
    .where(isNotNull(chatSessions.activeStreamId))
    .returning({ id: chatSessions.id });
  return rows.length;
}

/**
 * A marker younger than this is never taken over by the next turn's claim (`setActiveStream`).
 * What bounds a live turn is `CHAT_TURN_DEADLINE_MS`: past it the turn is aborted and its teardown
 * clears the marker. The claim stamps `updated_at` with the marker, so a marker older than the
 * deadline plus a teardown allowance is stale by construction.
 */
export const STALE_MARKER_MIN_AGE_MS = CHAT_TURN_DEADLINE_MS + 60_000;

/** No live turn holds the conversation: its marker is unset, or stale. */
export function noLiveTurn(now = Date.now()): SQL {
  return or(
    isNull(chatSessions.activeStreamId),
    lt(chatSessions.updatedAt, new Date(now - STALE_MARKER_MIN_AGE_MS)),
  )!;
}

/**
 * The marker a row keeps through a write that bumps `updated_at` (`SET active_stream_id = …`): its
 * own while a live turn holds it, null once stale. Bumping `updated_at` alone would make a dead
 * process's marker read live again for another {@link STALE_MARKER_MIN_AGE_MS}. The predicate sees
 * the row as it was before the statement.
 */
export function markerAfterTouch(now = Date.now()): SQL {
  return sql`CASE WHEN ${noLiveTurn(now)} THEN NULL ELSE ${chatSessions.activeStreamId} END`;
}

/** A live turn holds the conversation: the row-side twin of {@link noLiveTurn}. */
export function liveTurn(
  row: { activeStreamId: string | null; updatedAt: Date },
  now = Date.now(),
): boolean {
  return row.activeStreamId !== null && now - row.updatedAt.getTime() <= STALE_MARKER_MIN_AGE_MS;
}

/** What a turn read of its conversation and acts on: the claim compares the row against it. */
export interface TurnScope {
  spaceId: string | null;
  restricted: boolean;
}

/** The turn's choices: a person's send stores its own, a woken turn runs with those it read. */
export type ClaimedChoices = { sent: ChatTurnChoices } | { read: ChatTurnChoices | null };

/** What claiming a conversation for a turn answered: `claimed`, or why nothing was written. */
type StreamClaim = "claimed" | "scope_changed" | "in_flight";

/**
 * Claim a session for a turn: set its in-flight marker (free, or stale by
 * {@link STALE_MARKER_MIN_AGE_MS}) and `updated_at`, compare-and-set on the `scope` the turn read
 * (its origin space and limit: the limit PATCH is refused only while a live turn holds it, so a change
 * landing between the read and this claim refuses the turn). Writes the turn's verdict on each pin
 * it read and the row still holds as `skill_status`, and the choices a person sent; a woken turn's
 * claim fails instead when a send replaced the ones it read. A refused claim writes nothing. Answers
 * `claimed`, `scope_changed` (the scope moved, or the row is gone) or `in_flight` (another turn
 * holds the conversation, or held it since).
 * Emits no signal: the caller's next write does, or `clearActiveStream`.
 */
export async function setActiveStream(
  sessionId: string,
  streamId: string,
  scope: TurnScope,
  skillStatus: Readonly<Record<string, ChatSkillStatusEntry>>,
  choices: ClaimedChoices,
): Promise<StreamClaim> {
  const now = Date.now();
  const claimed = await db
    .update(chatSessions)
    .set({
      activeStreamId: streamId,
      updatedAt: new Date(),
      // Only the pins the row still holds: a skills PATCH landing since the turn read them wins.
      skillStatus: sql`(SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(${JSON.stringify(skillStatus)}::jsonb) WHERE key = ANY(${chatSessions.pinnedSkills}))`,
      ...("sent" in choices ? { turnChoices: choices.sent } : {}),
    })
    .where(
      and(
        eq(chatSessions.id, sessionId),
        eq(chatSessions.restricted, scope.restricted),
        sql`${chatSessions.spaceId} IS NOT DISTINCT FROM ${scope.spaceId}`,
        noLiveTurn(now),
        "read" in choices
          ? sql`${chatSessions.turnChoices} IS NOT DISTINCT FROM ${choices.read && JSON.stringify(choices.read)}::jsonb`
          : undefined,
      ),
    )
    .returning({ id: chatSessions.id });
  if (claimed.length > 0) return "claimed";
  const [row] = await db
    .select({
      activeStreamId: chatSessions.activeStreamId,
      updatedAt: chatSessions.updatedAt,
      spaceId: chatSessions.spaceId,
      restricted: chatSessions.restricted,
    })
    .from(chatSessions)
    .where(eq(chatSessions.id, sessionId))
    .limit(1);
  if (!row) return "scope_changed";
  // A live turn holding the conversation wins over a moved scope: the caller must wait, not resend.
  if (liveTurn(row, now)) return "in_flight";
  // The marker cleared between the two statements, or the scope moved: told apart here.
  return row.spaceId === scope.spaceId && row.restricted === scope.restricted
    ? "in_flight"
    : "scope_changed";
}

/**
 * Clear the in-flight marker once a turn finalizes (or fails) — but ONLY when
 * it still points at THIS turn. A stale marker is taken over by the
 * next claim (`setActiveStream`); the turn it belonged to, should its teardown
 * still run, must not wipe the marker of the turn that took it over.
 */
export async function clearActiveStream(sessionId: string, streamId: string): Promise<void> {
  const [row] = await db
    .update(chatSessions)
    .set({ activeStreamId: null })
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.activeStreamId, streamId)))
    .returning({ orgId: chatSessions.orgId, userId: chatSessions.userId });
  // The marker belongs to another turn → no row, no signal.
  if (row) notifySessionUpdate(sessionId, row.orgId, row.userId);
}
