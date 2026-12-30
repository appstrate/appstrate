// SPDX-License-Identifier: Apache-2.0

/**
 * What a run that continues another opens on, in this order: the results of the application's own
 * tools, the answer to the question the other ended on, each a `tool` entry, then the entry that
 * follows them. Every reader of it reads it here.
 */

import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import {
  ASK_USER_TOOL_NAME,
  questionOutcome,
  type QuestionOutcome,
} from "@appstrate/core/question";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { runNamed, type DbOrTx } from "../lib/db-helpers.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";

export interface Opening {
  /** The response to the question, and the outcome it records. */
  answer: { entry: TranscriptEntryBody; outcome: QuestionOutcome } | undefined;
  /** None when the process died before it was stored. */
  next: TranscriptEntryBody | undefined;
}

/**
 * The opening of the run whose first `entries` these are, all of them or more; `results`: some of the
 * application's come first.
 */
export function readOpening(
  entries: readonly TranscriptEntryBody[],
): Opening & { results: boolean } {
  const end = entries.findIndex((entry) => entry.kind !== "message" || entry.role !== "tool");
  const responses = end === -1 ? entries : entries.slice(0, end);
  const last = responses.at(-1);
  const outcome = last && recordedOutcome(last);
  return {
    results: responses.length > (outcome ? 1 : 0),
    answer: outcome && { entry: last, outcome },
    next: entries[responses.length],
  };
}

/** The outcome `entry` records, when it is the response to a question. */
export function recordedOutcome(entry: TranscriptEntryBody): QuestionOutcome | undefined {
  const part = entry.kind === "message" && entry.role === "tool" ? entry.parts[0] : undefined;
  return part?.name === ASK_USER_TOOL_NAME ? questionOutcome(part.response) : undefined;
}

/**
 * The opening of the run a query of `runs` reads. Two entries are loaded, whatever the number and the
 * weight of the application's results: the answer is the last of the leading `tool` entries.
 */
export const storedOpening = sql<Opening>`(
  WITH following AS (
    SELECT e.id, e.entry FROM ${transcriptEntries} e
    WHERE e.run_id = ${runs}.id AND e.entry ->> 'role' IS DISTINCT FROM 'tool'
    ORDER BY e.id LIMIT 1
  ), last_response AS (
    SELECT e.id, e.entry FROM ${transcriptEntries} e
    WHERE e.run_id = ${runs}.id
      AND e.id < coalesce((SELECT id FROM following), ${Number.MAX_SAFE_INTEGER}::bigint)
    ORDER BY e.id DESC LIMIT 1
  )
  SELECT coalesce(json_agg(opening.entry ORDER BY opening.id), '[]'::json)
  FROM (SELECT * FROM last_response UNION ALL SELECT * FROM following) opening
)`.mapWith((entries: TranscriptEntryBody[]): Opening => {
  const { answer, next } = readOpening(entries);
  return { answer, next };
});

/** How the run `runId` answered the one it continued. */
export async function openingAnswer(
  scope: SpaceScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<QuestionOutcome | undefined> {
  const [run] = await executor
    .select({ opening: storedOpening })
    .from(runs)
    .where(runNamed(scope, runId));
  return run?.opening.answer?.outcome;
}

/** The first `count` tool messages of the run `runId`: what it opened on comes before its own. */
export async function openingResponses(
  { orgId }: OrgScope,
  runId: string,
  count: number,
  executor: DbOrTx,
): Promise<TranscriptEntryBody[]> {
  const rows = await executor
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runId),
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.kind, "message"),
        sql`${transcriptEntries.entry} ->> 'role' = 'tool'`,
      ),
    )
    .orderBy(asc(transcriptEntries.id))
    .limit(count);
  return rows.map(({ entry }) => entry);
}

/** The position of the person's own entry; a message deleted since has none. */
export async function openingPosition({
  orgId,
  runId,
}: OrgScope & { runId: string }): Promise<number | undefined> {
  const [opening] = await db
    .select({ id: transcriptEntries.id })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.runId, runId),
        sql`${transcriptEntries.entry} ->> 'role' = 'user'`,
      ),
    )
    .orderBy(asc(transcriptEntries.id))
    .limit(1);
  return opening?.id;
}
