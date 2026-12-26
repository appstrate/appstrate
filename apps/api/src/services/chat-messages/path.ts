// SPDX-License-Identifier: Apache-2.0

/**
 * The path of a conversation: its head and every message it goes on from. A message edited, tried
 * again or answered otherwise is another one that continues the same message as the first
 * (`runs.previous_run_id`), and the head moves to it: the messages left behind stay, on a path of
 * their own. What the model reads and what the thread shows is one path, never the conversation.
 *
 * What belongs to no message (the notice of a run that ended) is on the path of the message it was
 * posted after ({@link entryOnPath}): a reader that holds it holds that path up to there.
 */

import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, runs, transcriptEntries } from "@appstrate/db/schema";
import type { ChatPath } from "@appstrate/core/chat-contract";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { conflict } from "../../lib/errors.ts";
import type { DbOrTx } from "../../lib/db-helpers.ts";

/** The head of a conversation, by its id. */
export const headOf = (orgId: string, chatSessionId: string): SQL => sql`(
  SELECT ${chatSessions.headRunId} FROM ${chatSessions}
  WHERE ${chatSessions.id} = ${chatSessionId} AND ${chatSessions.orgId} = ${orgId}
)`;

export async function readHead(orgId: string, chatSessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ headRunId: chatSessions.headRunId })
    .from(chatSessions)
    .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.orgId, orgId)));
  return row?.headRunId ?? null;
}

/** The run `head` (an expression) and every run it goes on from, by id: a run replied to included. */
export const pathTo = (orgId: SQL | string, head: SQL | string | null): SQL => sql`(
  WITH RECURSIVE path AS (
    SELECT head.id, head.previous_run_id FROM ${runs} head
    WHERE head.org_id = ${orgId} AND head.id = ${head}
    UNION
    SELECT turn.id, turn.previous_run_id FROM ${runs} turn JOIN path ON turn.id = path.previous_run_id
    WHERE turn.org_id = ${orgId}
  ) SELECT id FROM path
)`;

/**
 * Whether `runId` (an expression) is one of `path`. An array, so that an index of `runId` reads it:
 * `IN` beside an `OR` is a filter over the whole table.
 */
export const onPath = (runId: SQLWrapper | string, path: SQL): SQL<boolean> =>
  sql`${runId} = ANY(ARRAY${path})`;

/** The key, beside a notice in its step, of the message it was posted after. */
export const NOTICE_AFTER_KEY = "after_turn_id";

/**
 * Whether an entry of a conversation is on `path`: with its message, or, of no message, with the
 * one it was posted after. A notice that does not name it was posted while the conversation had a
 * single path: after the message stored last before it. One posted before any message is on all.
 */
export function entryOnPath(entries: typeof transcriptEntries, path: SQL): SQL {
  const message = sql`coalesce(
    ${entries.runId},
    ${entries.entry} -> 'data' ->> ${NOTICE_AFTER_KEY},
    (SELECT earlier.run_id FROM ${transcriptEntries} earlier
     WHERE earlier.chat_session_id = ${entries.chatSessionId} AND earlier.id < ${entries.id}
       AND earlier.run_id IS NOT NULL
     ORDER BY earlier.id DESC LIMIT 1))`;
  // `IN`, unlike `onPath`: a filter over many entries, which the planner hashes the path for.
  return sql`(${message} IS NULL OR ${message} IN ${path})`;
}

/** The refusal of what was asked of another path than the conversation's current one. */
export const headMoved = () =>
  conflict(
    "chat_head_moved",
    "The conversation went on from another message meanwhile. Load it again before you go on.",
  );

export const turnInFlight = () =>
  conflict(
    "chat_turn_in_flight",
    "A turn is already running in this conversation. Send the message again once it ends.",
  );

/** Whether the run `runId` is on the conversation's current path. */
export async function onCurrentPath(
  orgId: string,
  chatSessionId: string,
  runId: string,
  executor: DbOrTx = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ on: onPath(runId, pathTo(orgId, headOf(orgId, chatSessionId))) })
    .from(chatSessions)
    .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.orgId, orgId)));
  return row?.on === true;
}

/** The messages of a conversation, whatever their path, and its head. */
export interface MessageTree {
  headRunId: string | null;
  messages: ReadonlyMap<string, { previousRunId: string | null; startedAt: Date }>;
}

/** The first `count` entries of the run a query of `runs` reads. */
export const firstEntries = (count: number): SQL<TranscriptEntryBody[]> => sql`(
  SELECT coalesce(json_agg(first.entry ORDER BY first.id), '[]'::json) FROM (
    SELECT e.id, e.entry FROM ${transcriptEntries} e WHERE e.run_id = ${runs}.id
    ORDER BY e.id LIMIT ${count}
  ) first
)`;

/** The message `runId` of a conversation, as another version of it needs it. */
export interface ReplacedMessage {
  previousRunId: string | null;
  /** On the path that ends on the head it was looked up from. */
  onPath: boolean;
  /** Its first two entries. */
  opening: TranscriptEntryBody[];
}

/** The message `runId`, seen from the head `headRunId`; undefined for none of the conversation. */
export async function readReplaced(
  orgId: string,
  chatSessionId: string,
  runId: string,
  headRunId: string,
): Promise<ReplacedMessage | undefined> {
  const [message] = await db
    .select({
      previousRunId: runs.previousRunId,
      onPath: onPath(runs.id, pathTo(orgId, headRunId)),
      opening: firstEntries(2),
    })
    .from(runs)
    .where(
      and(eq(runs.id, runId), eq(runs.orgId, orgId), eq(runs.messageSessionId, chatSessionId)),
    );
  return message;
}

export async function readMessageTree(
  orgId: string,
  chatSessionId: string,
): Promise<MessageTree | null> {
  const rows = await db
    .select({
      headRunId: chatSessions.headRunId,
      id: runs.id,
      previousRunId: runs.previousRunId,
      startedAt: runs.startedAt,
    })
    .from(chatSessions)
    .leftJoin(runs, and(eq(runs.messageSessionId, chatSessions.id), eq(runs.orgId, orgId)))
    .where(and(eq(chatSessions.id, chatSessionId), eq(chatSessions.orgId, orgId)))
    .orderBy(runs.startedAt, runs.id);
  if (rows.length === 0) return null;
  return {
    headRunId: rows[0]!.headRunId,
    messages: new Map(
      rows.flatMap(({ id, previousRunId, startedAt }) =>
        id === null ? [] : [[id, { previousRunId, startedAt: startedAt! }] as const],
      ),
    ),
  };
}

/** The messages that continue each one, the oldest first; under `null`, those that open it. */
function versionsByPrevious({ messages }: MessageTree): Map<string | null, string[]> {
  const versions = new Map<string | null, string[]>();
  for (const [id, { previousRunId }] of messages) {
    const siblings = versions.get(previousRunId);
    if (siblings) siblings.push(id);
    else versions.set(previousRunId, [id]);
  }
  return versions;
}

/** The messages of the path that ends on `headRunId`, the first one first. */
export function messagesTo({ messages }: MessageTree, headRunId: string | null): string[] {
  const path: string[] = [];
  for (let id = headRunId; id !== null && messages.has(id); id = messages.get(id)!.previousRunId) {
    path.push(id);
  }
  return path.reverse();
}

/** The path on screen, with the versions of its messages that have several. */
export function pathOf(tree: MessageTree, headRunId = tree.headRunId): ChatPath {
  const versions = versionsByPrevious(tree);
  return {
    head_turn_id: headRunId,
    versions: messagesTo(tree, headRunId).flatMap((id) => {
      const siblings = versions.get(tree.messages.get(id)!.previousRunId)!;
      return siblings.length > 1 ? [{ turn_id: id, turn_ids: siblings }] : [];
    }),
  };
}

/**
 * The end of the path shown when the version `runId` is chosen: of the messages under it that none
 * continues, itself included, the one started last.
 */
export function endUnder(tree: MessageTree, runId: string): string {
  const next = versionsByPrevious(tree);
  const ends: string[] = [];
  const left = [runId];
  for (let id = left.pop(); id !== undefined; id = left.pop()) {
    const following = next.get(id);
    if (following) left.push(...following);
    else ends.push(id);
  }
  const startedAt = (id: string) => tree.messages.get(id)!.startedAt.getTime();
  return ends.reduce((last, id) =>
    startedAt(id) > startedAt(last) || (startedAt(id) === startedAt(last) && id > last) ? id : last,
  );
}
