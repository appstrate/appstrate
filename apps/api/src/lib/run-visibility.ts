// SPDX-License-Identifier: Apache-2.0

/**
 * Which runs a principal may read (RBAC spec §3.4).
 *
 * `runs:read` is ownership: the runs the caller launched, including the runs
 * of the caller's own schedules (a schedule carries its frozen actor, so its
 * runs are attributed to it). `runs:read-all` widens that to the whole space
 * — other members' runs, end-users' runs, and rows with no actor at all (both
 * columns NULL — no live launch path writes one).
 *
 * The narrowing predicate is `actorFilter`, never `actorScopeFilter`: the
 * latter's `user_id IS NULL` arm matches every end-user's run for a member
 * actor, which is precisely the supervision `read-all` exists to gate.
 *
 * A published file copies its run's attribution (`runs-events.ts`,
 * `getRunAttribution`), so the file row and the run row answer the same
 * ownership question — which is why the file surfaces test whichever of the
 * two they already have loaded rather than joining back to the other.
 *
 * A message of a conversation (`isChatMessage`) asks more than that rule: only its author reads it,
 * from the chat's own surfaces ({@link MessageReader}), while they read the conversation. Every form
 * of the rule leaves messages out unless it is given that reader, so a door that says nothing of
 * them answers as for a run that does not exist.
 *
 * One semantic, three shapes — the read-all test itself, a WHERE fragment for
 * the queries that list, and an ownership test for a loaded row; a request's door on ONE run is
 * `lib/named-run.ts`. Nothing re-derives ownership on its own. Continuing or replaying a run asks
 * more than reading it: {@link continuesRun}.
 */

import type { Context } from "hono";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  not,
  or,
  sql,
  type Column,
  type SQL,
} from "drizzle-orm";
import type { Actor } from "@appstrate/connect";
import { canReadRuns, RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { db } from "@appstrate/db/client";
import { sessionVisible, withAssistant } from "@appstrate/db/conversation-spaces";
import { chatSessions, runs, spaces } from "@appstrate/db/schema";
import {
  isChatMessage,
  notChatMessage,
  type MaybeMessage,
} from "../services/chat-messages/is-chat-message.ts";
import { actorFilter, getActor } from "./actor.ts";
import { callerSpaceGrant, readsAgentContent, type SpaceGrant } from "./permissions.ts";
import { requireAnyPermission } from "../middleware/require-permission.ts";
import type { AppEnv } from "../types/index.ts";

/**
 * Does this principal read the whole space's runs? Named for the question, not
 * for the permission string, so the SSE auth result's `canReadEveryRun` and the
 * subscriber filter's `readAll` ask this one predicate.
 */
export function canReadEveryRun(permissions: ReadonlySet<string>): boolean {
  return permissions.has("runs:read-all");
}

/** The guard on every surface `runs:read` opens, built from the tuple
 *  `canReadRuns` tests — one spelling of the disjunction, not two. */
export const requireRunsRead = requireAnyPermission(RUNS_READ_PERMISSIONS);

/** What the rule judges a loaded run on. */
export interface JudgedRun extends MaybeMessage {
  userId: string | null;
  endUserId: string | null;
}

/**
 * The person a request reads messages as: resolved by `messageReader` (`lib/named-run.ts`), which
 * gives none to an API key, an end user or an external client.
 */
export interface MessageReader {
  orgId: string;
  userId: string;
  /** The spaces they read conversations in now: a message is read while its conversation is. */
  spaceIds: readonly string[];
  /** Set for a message reading through its own tools: the one conversation it belongs to. */
  chatSessionId?: string;
}

/** The conversations `reader` reads, as a filter of `chat_sessions`. */
function conversationsOf(reader: MessageReader): SQL {
  return and(
    eq(chatSessions.orgId, reader.orgId),
    eq(chatSessions.userId, reader.userId),
    reader.chatSessionId === undefined ? undefined : eq(chatSessions.id, reader.chatSessionId),
    withAssistant,
    sessionVisible(reader.spaceIds),
  )!;
}

/** Who reads messages for a caller, resolved on the first message met: most requests meet none. */
export type ResolveMessageReader = () => Promise<MessageReader | null>;

/** The ids of the messages of `rows` the caller reads: none without `resolveReader`. */
export async function readableMessages(
  rows: readonly (JudgedRun & { id: string })[],
  actor: Actor,
  resolveReader: ResolveMessageReader | undefined,
): Promise<ReadonlySet<string>> {
  const messages = rows.filter(isChatMessage).filter((row) => ownsRun(actor, row));
  const reader = messages.length > 0 ? await resolveReader?.() : null;
  if (!reader) return new Set();
  const read = await db
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(
      and(
        inArray(chatSessions.id, [...new Set(messages.map((row) => row.messageSessionId))]),
        conversationsOf(reader),
      ),
    );
  const conversations = new Set(read.map((row) => row.id));
  return new Set(
    messages.filter((row) => conversations.has(row.messageSessionId)).map((row) => row.id),
  );
}

/** The in-memory twin of `actorFilter` on a loaded run row: did this principal launch it? */
export function ownsRun(actor: Actor, row: Omit<JudgedRun, "messageSessionId">): boolean {
  return actor.type === "end_user" ? row.endUserId === actor.id : row.userId === actor.id;
}

/** Whether a caller holding `permissions` in a run's space reads that loaded run; never a message. */
export function readsRun(permissions: ReadonlySet<string>, actor: Actor, row: JudgedRun): boolean {
  return !isChatMessage(row) && (canReadEveryRun(permissions) || ownsRun(actor, row));
}

/**
 * Whether a caller holding `permissions` in a run's space may continue that loaded run, or replay it
 * (`rerun_from`). The new run is told the whole exchange, or given the same input, so the caller must
 * read all of it: the run, and what it was given (its input, its task), which `agents:read` shows.
 * Its own runs are the exception, without which a `runner` could hold no conversation: one it did not
 * launch by hand (a schedule that runs as it, a run of its API key's creator) can so tell it an input
 * it is not shown. A message is continued from its conversation, never here.
 */
export function continuesRun(
  permissions: ReadonlySet<string>,
  actor: Actor,
  row: JudgedRun,
): boolean {
  return (
    canReadRuns((permission) => permissions.has(permission)) &&
    readsRun(permissions, actor, row) &&
    (readsAgentContent(permissions) || ownsRun(actor, row))
  );
}

/**
 * WHERE fragment for the runs `grants` open: every run of a space whose grant
 * reads them all ({@link canReadEveryRun}), the actor's own elsewhere — or
 * everywhere when `ownOnly` (`?user=me`). No grant (or no actor where one is
 * needed), no row. The one statement of the rule as SQL: a single-space query
 * passes the one grant of its space ({@link runVisibilityFilter}).
 *
 * "Mine" is one predicate whether it comes from the permission or from
 * `ownOnly`, so a caller holding `read-all` who asks for `user=me` reads
 * exactly the rows a plain `runs:read` caller reads.
 *
 * `run`: another alias of the table, in a query that reads a second run beside the listed one.
 * `messages`: the reader whose messages are read too; without one, none is.
 */
export function runReadCondition(
  grants: readonly SpaceGrant[],
  actor: Actor | null,
  options: {
    ownOnly?: boolean;
    run?: Record<"spaceId" | "userId" | "endUserId" | "messageSessionId", Column>;
    messages?: MessageReader | null;
  } = {},
): SQL {
  const { ownOnly = false, run = runs, messages } = options;
  const readAll = (g: SpaceGrant) => !ownOnly && canReadEveryRun(g.permissions);
  const everyRun = grants.filter(readAll).map((g) => g.spaceId);
  const ownRuns = grants.filter((g) => !readAll(g)).map((g) => g.spaceId);
  const reach: SQL[] = [];
  if (everyRun.length) reach.push(inArray(run.spaceId, everyRun));
  if (ownRuns.length && actor) {
    reach.push(
      and(
        inArray(run.spaceId, ownRuns),
        actorFilter(actor, { userId: run.userId, endUserId: run.endUserId }),
      )!,
    );
  }
  const reached = or(...reach);
  if (!reached) return sql`false`;
  if (!messages) return and(reached, notChatMessage(run))!;
  return and(reached, or(notChatMessage(run), messageOf(messages, run)))!;
}

/** The messages `reader` reads, as a filter of `run`. */
function messageOf(
  reader: MessageReader,
  run: Record<"userId" | "messageSessionId", Column> = runs,
): SQL {
  return and(
    eq(run.userId, reader.userId),
    exists(
      db
        .select({ one: sql`1` })
        .from(chatSessions)
        .where(and(eq(chatSessions.id, run.messageSessionId), conversationsOf(reader))),
    ),
  )!;
}

/** Whether the run `runId` names is a message `reader` reads, for a row that names it. */
export function ofReadMessage(runId: Column, reader: MessageReader): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(runs)
      .where(and(eq(runs.id, runId), messageOf(reader))),
  );
}

/**
 * Whether `row` hangs off a message hidden from `reader`, for the rows of `orgId` a list keeps. A
 * message runs in its author's personal space, and what hangs off it lives there: the run of a row
 * of any other space is not looked up.
 */
export function ofHiddenMessage(
  orgId: string,
  row: Record<"runId" | "spaceId", Column>,
  reader: MessageReader | null | undefined,
): SQL {
  const personal = db
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), isNotNull(spaces.ownerUserId)));
  const hidden = db
    .select({ one: sql`1` })
    .from(runs)
    .where(
      and(
        eq(runs.id, row.runId),
        not(notChatMessage()),
        reader ? not(messageOf(reader)) : undefined,
      ),
    );
  return and(inArray(row.spaceId, personal), exists(hidden))!;
}

/** WHERE fragment narrowing `runs` to what the caller may read in the request's space. */
export function runVisibilityFilter(c: Context<AppEnv>): SQL {
  return runReadCondition([callerSpaceGrant(c)], getActor(c));
}
