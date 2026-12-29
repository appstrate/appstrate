// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations held with runs (`previous_response_id`), as conditions on `runs`. The opener is
 * the earliest run and names no conversation. A chat session is another thing (`own-conversation.ts`),
 * though its messages, for the one reader of them, continue one another as any run does.
 */

import {
  and,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Actor } from "@appstrate/connect";
import { db } from "@appstrate/db/client";
import { likeContains } from "@appstrate/db/like-pattern";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import type { EnrichedRun } from "@appstrate/shared-types";
import { actorOwns } from "./actor.ts";
import { readsAgentContent, type SpaceGrant } from "./permissions.ts";
import { canReadEveryRun } from "./run-visibility.ts";

/** The id of the run that opened the conversation, which may be deleted. */
export const conversationKey = sql<string>`coalesce(${runs.conversationId}, ${runs.id})`;

/** The runs whose {@link conversationKey} is `key`, in the form the indexes answer. */
export function runsOfConversation(key: string | AnyPgColumn): SQL {
  return or(and(eq(runs.id, key), isNull(runs.conversationId)), eq(runs.conversationId, key))!;
}

/** What of a run says who may go on with its exchange by messages, named as a read gives it. */
type MessagedRun = Pick<
  EnrichedRun,
  | "message_field"
  | "packageId"
  | "package_ephemeral"
  | "runOrigin"
  | "client_tools"
  | "of_assistant"
  | "root_run_id"
  | "origin_chat_session_id"
  | "message_session_id"
  | "userId"
  | "endUserId"
>;

/** The columns of {@link MessagedRun}, for a select on `runs` that joins `packages`. */
export const messagedRunColumns = {
  message_field: runs.messageField,
  packageId: runs.packageId,
  package_ephemeral: sql<boolean>`coalesce(${packages.ephemeral}, false)`,
  runOrigin: runs.runOrigin,
  client_tools: runs.clientTools,
  of_assistant: runs.ofAssistant,
  root_run_id: runs.rootRunId,
  origin_chat_session_id: runs.originChatSessionId,
  message_session_id: runs.messageSessionId,
  userId: runs.userId,
  endUserId: runs.endUserId,
};

/**
 * Whether `actor` may go on with the exchange of `run` by messages, as far as the run says: theirs,
 * of a saved agent that names a message field and is no assistant, run by the platform with none of
 * an application's tools, launched neither by a chat conversation nor as a sub-run.
 */
export function takesMessages<R extends MessagedRun>(
  actor: Actor | null,
  run: R,
): run is R & { message_field: string; packageId: string } {
  return (
    run.message_field !== null &&
    run.packageId !== null &&
    !run.package_ephemeral &&
    run.runOrigin !== "remote" &&
    run.client_tools === null &&
    !run.of_assistant &&
    run.root_run_id === null &&
    run.origin_chat_session_id === null &&
    run.message_session_id === null &&
    actorOwns(actor, run)
  );
}

/**
 * Whether a run is a message: it is one of a chat session, it continues a run, or one of `readable`
 * continues it. Never NULL, so `not()` is its complement. The inner `runs` is wrapped: `readable` is
 * written on `runs` and would capture the outer row.
 */
export function inConversation(readable: SQL): SQL {
  const continuing = db
    .select({ conversationId: runs.conversationId })
    .from(runs)
    // Implied below; stated for the partial index.
    .where(and(isNotNull(runs.conversationId), readable))
    .as("continuing");
  return or(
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

/** Who is told the name of a conversation. */
export interface NameReader {
  orgId: string;
  actor: Actor | null;
  grants: readonly SpaceGrant[];
}

/** Whether the named conversation of a `chat_sessions` row is the actor's own. */
export function ownName(actor: Actor | null): SQL {
  return actor?.type === "user" ? eq(chatSessions.userId, actor.id) : sql`false`;
}

/**
 * Whether the reader is told the name a `chat_sessions` row holds: its person, and who reads the
 * input of all their runs, where it comes from. A run of the reader's own in the exchange gives them
 * nothing of its person's.
 */
export function nameServed({ actor, grants }: NameReader): SQL {
  const spaceIds = grants
    .filter((g) => canReadEveryRun(g.permissions) && readsAgentContent(g.permissions))
    .map((g) => g.spaceId);
  return or(ownName(actor), inArray(chatSessions.spaceId, spaceIds))!;
}

/**
 * Whether a run is a message of a conversation whose name holds `text`, for who is told that name
 * beside the runs of `readable`.
 */
export function nameHolds(text: string, readable: SQL, reader: NameReader): SQL {
  return and(
    exists(
      db
        .select({ one: sql`1` })
        .from(chatSessions)
        .where(
          and(
            eq(chatSessions.exchangeId, conversationKey),
            eq(chatSessions.orgId, reader.orgId),
            nameServed(reader),
            ilike(chatSessions.title, likeContains(text)),
          ),
        ),
    ),
    inConversation(readable),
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
