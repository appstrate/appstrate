// SPDX-License-Identifier: Apache-2.0

/**
 * Which run a launch may continue (`previous_response_id`), and the conversation it then joins. The
 * one judgment of every door: the launch route, a run's own `start_run`, a replayed continuation.
 * A message of a chat conversation is continued by the chat alone (`chat-messages/launch.ts`).
 */

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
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
import { answeredOnOtherPaths } from "./chat-messages/agent-answer.ts";
import { isInlineShadowPackageId } from "./inline-shadow-package.ts";
import { getLatestVersionInfo } from "./package-versions.ts";
import { askingColumns, assertAwaits, type AnswerDoor } from "./run-answer.ts";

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
  /** The values of its input that name a file: by its `appfile://` URI, or sent inline. */
  fileValues: string[];
}

export interface RunContinuation {
  conversationId: string;
  /** From the run that opened the conversation to the one continued, never empty. */
  turns: readonly [ConversationTurn, ...ConversationTurn[]];
  /** The run that continued it before, which this launch does again (`rerun_from`). */
  replays?: string | undefined;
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
    replays?: string | undefined;
  },
): Promise<RunContinuation> {
  const { saved, previousRunId, mayContinue, by, replays } = launch;
  const [previous] = await db
    .select({
      ...askingColumns,
      packageId: runs.packageId,
      versionRef: runs.versionRef,
      conversationId: runs.conversationId,
    })
    .from(runs)
    .where(runNamed(scope, previousRunId))
    .limit(1);
  if (!previous || !mayContinue(previous)) throw notFound("Run not found");
  if (previous.status === "input_required") {
    await assertAwaits(db, scope.orgId, previous, answerDoor(by, replays));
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

  const conversationId = previous.conversationId ?? previousRunId;
  const turns = await readTurns(scope, previousRunId, mayContinue);
  // Complete when the walk reaches the run that opened the conversation.
  if (turns?.[0].runId !== conversationId) throw previousContextUnavailable(previousRunId);
  return { conversationId, turns, replays };
}

/** `by`, for a launch that may do `replays` again, or answer on a path of its conversation of its own. */
export function answerDoor(
  by: Pick<AnswerDoor, "actor" | "runId">,
  replays?: string | undefined,
): AnswerDoor {
  const again = or(
    replays === undefined ? undefined : eq(runs.id, replays),
    by.runId === null || by.actor === null ? undefined : answeredOnOtherPaths(by.runId, by.actor),
  );
  return again ? { ...by, again } : by;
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

/**
 * The run and those it continues, oldest first, in one query: the walk follows primary keys, so it
 * costs the length of the chain and not the conversation's other forks. `null` when one of them
 * cannot give its context back. A run deleted from the chain ends the walk early.
 */
async function readTurns(
  { orgId, spaceId }: SpaceScope,
  runId: string,
  mayContinue: MayContinue,
): Promise<[ConversationTurn, ...ConversationTurn[]] | null> {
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
        // Not the whole input, of up to 10 MiB, of every turn.
        fileValues: sql<string[]>`COALESCE(jsonb_path_query_array(${runs.input},
          '$.* ? (@ starts with "appfile://" || @ starts with "data:")'), '[]'::jsonb)`,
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
  const turns: ConversationTurn[] = [];
  for (let next: string | null = runId; next !== null;) {
    const row = byId.get(next);
    if (!row || row.runOrigin !== "platform" || !row.opened || !mayContinue(row.launcher)) {
      return null;
    }
    turns.push(row.turn);
    next = row.previousRunId;
  }
  return turns.reverse() as [ConversationTurn, ...ConversationTurn[]];
}
