// SPDX-License-Identifier: Apache-2.0

/**
 * Where a run and the runs launched below it stand, in one bounded read: what
 * `GET /api/runs/{id}/progress` serves, and what a parent run reads of its children
 * (`run-tree-tools.ts`, `run-tree-watch.ts`).
 *
 * It quotes the `log` lines and names a tool, nothing else of a transcript: no message text and no
 * tool argument, so a reader `runTranscriptWithheld` withholds messages from needs no filter here.
 */

import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { activeRunStatusValues, type RunStatus } from "@appstrate/core/run-status";
import type { OrgScope } from "../lib/scope.ts";
import { descendantIds, hostedSecondsLeft } from "./run-tree.ts";

/** Above a tree's living runs (`RUN_TREE_MAX_LIVING_DESCENDANTS` and the root): all are listed. */
export const RUN_PROGRESS_MAX_RUNS = 25;
export const RUN_PROGRESS_MAX_LINES = 5;
export const RUN_PROGRESS_MAX_LINE_CHARS = 300;

interface RunProgressLine {
  at: string;
  level: string;
  message: string;
}

interface RunProgressEntry {
  id: string;
  /** The run that launched it. */
  origin_run_id: string | null;
  packageId: string | null;
  agent_name: string | null;
  status: RunStatus;
  /** When it was launched: a wait in the run queue counts. */
  started_at: string;
  completed_at: string | null;
  elapsed_seconds: number;
  /** When its transcript last grew; `null` before its first entry. */
  last_activity_at: string | null;
  /** The tool whose response a living run waits for. */
  calling_tool: string | null;
  /** Its last `log` lines, oldest first. */
  log: RunProgressLine[];
}

export interface RunProgress {
  id: string;
  /** The run itself, then the runs launched below it, in launch order. */
  runs: RunProgressEntry[];
  /** Readable runs over the cap, the ones that ended first. */
  omitted_runs: number;
}

/** The runs listed: the root, the living ones, then the last to have ended. */
function readRows(orgId: string, runId: string, readable?: SQL) {
  // One list of ids: `id = … OR id IN (…)` scans the whole table.
  const tree = sql`(SELECT ${runId}::text AS id UNION ALL SELECT id FROM ${descendantIds(orgId, runId)} below)`;
  return db
    .select({
      id: runs.id,
      originRunId: runs.originRunId,
      packageId: runs.packageId,
      agentName: runs.agentName,
      status: runs.status,
      startedAt: runs.startedAt,
      completedAt: runs.completedAt,
      found: sql<number>`count(*) OVER ()`.mapWith(Number),
    })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, tree), readable))
    .orderBy(
      desc(eq(runs.id, runId)),
      desc(inArray(runs.status, [...activeRunStatusValues])),
      sql`${runs.completedAt} DESC NULLS LAST`,
      desc(runs.id),
    )
    .limit(RUN_PROGRESS_MAX_RUNS);
}

/** The last `log` lines of each run, by run, newest first. */
function readLines(ids: string[]) {
  const message = sql`(${transcriptEntries.entry} -> 'data' ->> 'message')`;
  const last = db
    .select({
      id: transcriptEntries.id,
      at: transcriptEntries.createdAt,
      level: sql<string>`${transcriptEntries.entry} ->> 'level'`.as("level"),
      // Drizzle writes an alias without its table: `message` would be ambiguous with `runs.message`.
      message: sql<string>`CASE WHEN char_length(${message}) > ${RUN_PROGRESS_MAX_LINE_CHARS}
        THEN left(${message}, ${RUN_PROGRESS_MAX_LINE_CHARS - 1}) || '…' ELSE ${message} END`.as(
        "line",
      ),
    })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runs.id),
        eq(transcriptEntries.kind, "step"),
        sql`(${transcriptEntries.entry} ->> 'type') = 'log'`,
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(RUN_PROGRESS_MAX_LINES)
    .as("last_lines");
  return db
    .select({ runId: runs.id, at: last.at, level: last.level, message: last.message })
    .from(runs)
    .innerJoinLateral(last, sql`true`)
    .where(inArray(runs.id, ids))
    .orderBy(desc(last.id));
}

/**
 * Each run's last entry, and the first call of its last assistant message with no response. The
 * calls of a message that failed or was stopped never ran.
 */
function readActivity(ids: string[]) {
  const ofRun = eq(transcriptEntries.runId, runs.id);
  const newest = db
    .select({ at: transcriptEntries.createdAt })
    .from(transcriptEntries)
    .where(ofRun)
    .orderBy(desc(transcriptEntries.id))
    .limit(1)
    .as("newest");
  const said = db
    .select({ id: transcriptEntries.id, entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        ofRun,
        eq(transcriptEntries.kind, "message"),
        sql`(${transcriptEntries.entry} ->> 'role') = 'assistant'`,
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(1)
    .as("said");
  return db
    .select({
      runId: runs.id,
      at: newest.at,
      callingTool: sql<string | null>`(
        SELECT call.part ->> 'name'
        FROM json_array_elements(${said.entry} -> 'parts') WITH ORDINALITY AS call(part, position)
        WHERE call.part ->> 'type' = 'tool_call'
          AND coalesce(${said.entry} ->> 'finish_reason', '') NOT IN ('error', 'cancelled')
          AND NOT EXISTS (
          SELECT 1 FROM ${transcriptEntries} answer
          WHERE answer.run_id = ${runs.id} AND answer.id > ${said.id}
            AND answer.entry::jsonb @> jsonb_build_object('parts', jsonb_build_array(
              jsonb_build_object('type', 'tool_call_response', 'id', call.part -> 'id'))))
        ORDER BY call.position LIMIT 1)`,
    })
    .from(runs)
    .innerJoinLateral(newest, sql`true`)
    .leftJoinLateral(said, sql`true`)
    .where(inArray(runs.id, ids));
}

/**
 * `null` when there is no run `runId`, or `readable` excludes it. `readable` is the caller's read
 * rule on `runs` (`runVisibilityFilter`), asked of every run listed; a caller authorised by descent
 * passes none.
 */
export async function readRunProgress(
  scope: OrgScope,
  runId: string,
  readable?: SQL,
): Promise<RunProgress | null> {
  const rows = await readRows(scope.orgId, runId, readable);
  // The root sorts first; without it, its descendants are not served either.
  if (rows[0]?.id !== runId) return null;
  const ids = rows.map((row) => row.id);
  const [lines, activity] = await Promise.all([readLines(ids), readActivity(ids)]);
  const linesOf = Map.groupBy(lines, (line) => line.runId);
  const activityOf = new Map(activity.map((row) => [row.runId, row]));
  const now = Date.now();
  const [root, ...below] = rows;
  below.sort((a, b) => +a.startedAt - +b.startedAt || (a.id < b.id ? -1 : 1));
  return {
    id: runId,
    runs: [root!, ...below].map((row) => ({
      id: row.id,
      origin_run_id: row.originRunId,
      packageId: row.packageId,
      agent_name: row.agentName,
      status: row.status,
      started_at: row.startedAt.toISOString(),
      completed_at: row.completedAt?.toISOString() ?? null,
      elapsed_seconds: Math.max(
        0,
        Math.round(((row.completedAt?.getTime() ?? now) - row.startedAt.getTime()) / 1000),
      ),
      last_activity_at: activityOf.get(row.id)?.at.toISOString() ?? null,
      calling_tool: ACTIVE_RUN_STATUSES.has(row.status)
        ? (activityOf.get(row.id)?.callingTool ?? null)
        : null,
      log: (linesOf.get(row.id) ?? [])
        .map(({ at, level, message }) => ({ at: at.toISOString(), level, message }))
        .reverse(),
    })),
    omitted_runs: rows[0].found - rows.length,
  };
}

/** Where a child stands, as its parent reads it: with the time each run hosted here has left. */
interface ChildProgress extends RunProgress {
  runs: Array<RunProgressEntry & { remaining_seconds?: number }>;
}

/** {@link readRunProgress} for the parent of `runId`, whom descent authorises. */
export async function readChildProgress(
  scope: OrgScope,
  runId: string,
): Promise<ChildProgress | null> {
  const progress = await readRunProgress(scope, runId);
  if (!progress) return null;
  return {
    ...progress,
    runs: progress.runs.map((run) => {
      const left = hostedSecondsLeft(run.id);
      return left === undefined ? run : { ...run, remaining_seconds: left };
    }),
  };
}
