// SPDX-License-Identifier: Apache-2.0

/**
 * Which run a launch may continue (`previous_response_id`), and the conversation it then joins. The
 * one judgment of every door: the launch route, a run's own `start_run`, a replayed continuation.
 * A message of a chat conversation is continued by the chat alone (`chat-messages/launch.ts`).
 */

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { db } from "@appstrate/db/client";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { runNamed } from "../lib/db-helpers.ts";
import { conflict, notFound } from "../lib/errors.ts";
import type { JudgedRun } from "../lib/run-visibility.ts";
import type { SpaceScope } from "../lib/scope.ts";
import type { LoadedPackage } from "../types/index.ts";
import { draftVersionRef, versionRefOf } from "./agent-version-resolver.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import { getLatestVersionInfo } from "./package-versions.ts";
import { askingColumns, assertAwaits, type AnswerDoor } from "./run-answer.ts";
import { givenFileValues, type GivenToRun } from "./state/run-messages.ts";

/** What of a run says who may continue it. */
const launcherColumns = {
  userId: runs.userId,
  endUserId: runs.endUserId,
  originRunId: runs.originRunId,
  messageSessionId: runs.messageSessionId,
};

/** Whether the caller of a launch may continue a run of its space (`continuesRun`). */
type MayContinue = (run: JudgedRun & { originRunId: string | null }) => boolean;

/** One finished run of the conversation, as the run that continues it needs it. */
export interface ConversationTurn {
  runId: string;
  status: (typeof runs.$inferSelect)["status"];
  /** It asked, and nobody was left to answer: it had ended by itself, whatever its status says. */
  abandoned: boolean;
  modelId: string | null;
  /** The connection that served it; `null` for a platform key or an alias. */
  modelCredentialId: string | null;
  /** What names a file it was given (`givenFileValues`): an `appfile://` URI, or one sent inline. */
  fileValues: string[];
}

export interface RunContinuation extends Pick<AnswerDoor, "again" | "resends"> {
  /** The run that opened the exchange. */
  exchangeId: string;
  /** From that run to the one continued, never empty. */
  turns: readonly [ConversationTurn, ...ConversationTurn[]];
}

/** Whether `entry` is what a run outside the chat opens on: its task. */
export function opensTurn(entry: TranscriptEntryBody): boolean {
  return entry.kind === "message" && entry.role === "user";
}

/** {@link opensTurn} on the stored entries. */
const OPENING: SQL = and(
  eq(transcriptEntries.kind, "message"),
  sql`${transcriptEntries.entry} ->> 'role' = 'user'`,
)!;

/** The run it continues. */
export function continuedTurn({ turns }: RunContinuation): ConversationTurn {
  return turns[turns.length - 1]!;
}

export function continuedRunId(continuation: RunContinuation): string {
  return continuedTurn(continuation).runId;
}

/** A run of the chain is gone, purged, unreadable, or was executed outside the platform. */
export function previousContextUnavailable(runId: string) {
  return conflict(
    "previous_run_context_unavailable",
    `The context of run '${runId}' is no longer whole: it, or a run it continues, was deleted, has ` +
      "no stored transcript, was executed outside the platform, or is not yours to continue. Launch " +
      "without `previous_response_id`, or continue an earlier run.",
  );
}

/** The saved agent a launch resolved, and the published version it runs (absent: the draft). */
export interface SavedAgentLaunch {
  agent: LoadedPackage;
  overrideVersionLabel: string | undefined;
}

/**
 * The conversation a launch joins by continuing `previousRunId`: a launch of `saved` a run of that
 * agent at that version, an inline launch any inline run, since each states its own definition.
 * Throws the refusal of the first rule the run breaks, a run the caller may not continue being a
 * missing one; writes nothing. A run that asked is judged again when the new one is created.
 */
export async function resolveRunContinuation(
  scope: SpaceScope,
  launch: {
    /** Absent for an inline launch. */
    saved?: SavedAgentLaunch | undefined;
    previousRunId: string;
    mayContinue: MayContinue;
    /** Who launches, for a run that asked: more is required to answer than to continue. */
    by: Pick<AnswerDoor, "actor" | "runId">;
  } & Pick<AnswerDoor, "again" | "resends">,
): Promise<RunContinuation> {
  const { saved, previousRunId, mayContinue, by, again, resends } = launch;
  const [previous] = await db
    .select({
      ...askingColumns,
      packageId: runs.packageId,
      versionRef: runs.versionRef,
      exchangeId: runs.exchangeId,
    })
    .from(runs)
    .where(runNamed(scope, previousRunId))
    .limit(1);
  if (!previous || !mayContinue(previous)) throw notFound("Run not found");
  if (previous.status === "input_required") {
    await assertAwaits(db, scope.orgId, previous, { ...by, again, resends });
  }
  if (
    saved ? previous.packageId !== saved.agent.id : !isInlineShadowPackageId(previous.packageId)
  ) {
    throw conflict(
      "previous_run_agent_mismatch",
      saved
        ? `Run '${previousRunId}' is not a run of '${saved.agent.id}': an agent continues its own runs only`
        : `Run '${previousRunId}' is not an inline run: an inline run continues inline runs only`,
    );
  }
  if (!TERMINAL_RUN_STATUSES.has(previous.status)) {
    throw conflict(
      "previous_run_not_finished",
      `Run '${previousRunId}' has not finished (${previous.status}): it can be continued once it has ended`,
    );
  }
  if (saved && !(await launchesVersion(saved, previous.versionRef))) {
    throw conflict(
      "previous_run_version_mismatch",
      `Run '${previousRunId}' ran another version of '${saved.agent.id}' than this launch: launch it with ` +
        `version=${previous.versionRef} to continue that run`,
    );
  }

  const exchangeId = previous.exchangeId ?? previousRunId;
  const exchange = { id: previousRunId, exchangeId };
  const turns = await readTurns(scope, exchange, mayContinue, FILE_VALUES);
  if (!turns) throw previousContextUnavailable(previousRunId);
  return { exchangeId, turns, again, resends };
}

/**
 * Whether the launch runs what a run recorded as `versionRef` ran. A run of a draft that is its
 * latest published version to the letter is recorded under that version (`draftVersionRef`), so a
 * draft matches both.
 */
async function launchesVersion(
  { agent, overrideVersionLabel }: SavedAgentLaunch,
  versionRef: string,
): Promise<boolean> {
  if (versionRefOf(overrideVersionLabel) === versionRef) return true;
  if (overrideVersionLabel !== undefined || agent.source === "system") return false;
  return draftVersionRef(agent, await getLatestVersionInfo(agent.id)) === versionRef;
}

/** {@link ConversationTurn.fileValues}, and not the whole input, of up to 10 MiB, of every turn. */
const FILE_VALUES = sql`jsonb_build_object(
  'input', jsonb_path_query_array(${runs.input},
    '$.* ? (@ starts with "appfile://" || @ starts with "data:")'),
  'message', ${runs.message} - 'text',
  'contextFiles', ${runs.contextFiles}
)`.mapWith((given: GivenToRun<string[] | null>) =>
  givenFileValues(given).flatMap((value) => value ?? []),
);

type Exchange = { id: string; exchangeId: string | null };

/**
 * Whether the run and those it continues can all give their context back. Reads none of what they
 * were given: a file sent inline is there whole.
 */
export async function isContextWhole(
  scope: SpaceScope,
  exchange: Exchange,
  mayContinue: MayContinue,
): Promise<boolean> {
  return (await readTurns(scope, exchange, mayContinue, sql<null>`null`)) !== null;
}

/**
 * The run and those it continues, oldest first, in one query: the walk follows primary keys, so it
 * costs the length of the chain and not the conversation's other forks. `null` when one of them
 * cannot give its context back, or is gone: the walk then ends before the run that opened the
 * conversation.
 */
async function readTurns<Values>(
  { orgId, spaceId }: SpaceScope,
  { id: runId, exchangeId }: Exchange,
  mayContinue: MayContinue,
  fileValues: SQL<Values>,
) {
  const chain = sql`(
    WITH RECURSIVE chain AS (
      SELECT id, previous_run_id FROM ${runs}
      WHERE id = ${runId} AND org_id = ${orgId} AND space_id = ${spaceId}
      UNION
      SELECT turn.id, turn.previous_run_id FROM ${runs} turn JOIN chain ON turn.id = chain.previous_run_id
      WHERE turn.org_id = ${orgId} AND turn.space_id = ${spaceId}
    ) SELECT id FROM chain
  )`;
  const rows = await db
    .select({
      turn: {
        runId: runs.id,
        status: runs.status,
        abandoned: sql<boolean>`coalesce(${runs.error} = ${QUESTION_ABANDONED}, false)`,
        modelId: runs.modelId,
        modelCredentialId: runs.modelCredentialId,
        fileValues,
      },
      previousRunId: runs.previousRunId,
      runOrigin: runs.runOrigin,
      launcher: launcherColumns,
      // Not an EXISTS: the planner may answer that one with a scan of every run's entries.
      opened: sql<boolean | null>`(${db
        .select({ stored: sql`true` })
        .from(transcriptEntries)
        .where(
          and(eq(transcriptEntries.runId, runs.id), eq(transcriptEntries.orgId, orgId), OPENING),
        )
        .limit(1)})`,
    })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), eq(runs.spaceId, spaceId), inArray(runs.id, chain)));

  const byId = new Map(rows.map((row) => [row.turn.runId, row]));
  const turns: (typeof rows)[number]["turn"][] = [];
  for (let next: string | null = runId; next !== null;) {
    const row = byId.get(next);
    if (!row || row.runOrigin !== "platform" || !row.opened || !mayContinue(row.launcher)) {
      return null;
    }
    turns.push(row.turn);
    next = row.previousRunId;
  }
  const [opening, ...rest] = turns.reverse();
  return opening?.runId === (exchangeId ?? runId) ? ([opening, ...rest] as const) : null;
}
