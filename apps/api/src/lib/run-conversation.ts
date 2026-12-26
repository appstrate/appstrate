// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations held with runs (`previous_response_id`), as conditions on `runs`. The opener is
 * the earliest run and names no conversation. A chat session is another thing (`own-conversation.ts`),
 * though its messages, for the one reader of them, continue one another as any run does.
 */

import { and, eq, exists, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { readAgentInteractionMode } from "@appstrate/core/validation";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";

/**
 * The Conversation mark of an agent's saved manifest, as a column of `packages`: what a run records
 * when it is created, whatever version it executes. Never the whole manifest, which can be large.
 */
export const savedInteractionMode = sql`${packages.draftManifest} -> '_meta'`.mapWith(
  (meta: unknown) =>
    readAgentInteractionMode({ _meta: packages.draftManifest.mapFromDriverValue(meta as never) }),
);

/** The id of the run that opened the conversation, which may be deleted. */
export const conversationKey = sql<string>`coalesce(${runs.conversationId}, ${runs.id})`;

/** The runs whose {@link conversationKey} is `key`, in the form the indexes answer. */
export function runsOfConversation(key: string | AnyPgColumn): SQL {
  return or(and(eq(runs.id, key), isNull(runs.conversationId)), eq(runs.conversationId, key))!;
}

/**
 * Whether a run is a message: its agent is marked, it is one of a chat session, it continues a run,
 * or one of `readable` continues it. Never NULL, so `not()` is its complement. The inner `runs` is
 * wrapped: `readable` is written on `runs` and would capture the outer row.
 */
export function inConversation(readable: SQL): SQL {
  const continuing = db
    .select({ conversationId: runs.conversationId })
    .from(runs)
    // Implied below; stated for the partial index.
    .where(and(isNotNull(runs.conversationId), readable))
    .as("continuing");
  return or(
    sql`${runs.interactionMode} is not distinct from 'conversation'`,
    isNotNull(runs.messageSessionId),
    isNotNull(runs.conversationId),
    exists(
      db
        .select({ one: sql`1` })
        .from(continuing)
        .where(eq(continuing.conversationId, runs.id)),
    ),
  )!;
}

/**
 * Whether a run is the latest `filter` keeps of its conversation, in the order of the run lists. An
 * anti-join, not a window, so that a page stays an index walk that stops at its limit.
 */
export function latestOfConversation(filter: SQL): SQL {
  const later = db
    .select({ conversationId: runs.conversationId, startedAt: runs.startedAt, id: runs.id })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(filter)
    .as("later");
  return notExists(
    db
      .select({ one: sql`1` })
      .from(later)
      .where(
        and(
          eq(later.conversationId, conversationKey),
          sql`(${later.startedAt}, ${later.id}) > (${runs.startedAt}, ${runs.id})`,
        ),
      ),
  );
}
