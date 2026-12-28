// SPDX-License-Identifier: Apache-2.0

/**
 * The runs a conversation launched: those that ended without telling it, and how it is told; those
 * still going; the last one of an agent, to continue.
 *
 * A run is OWED to the conversation that launched it from its terminal status until the
 * conversation is told its end: `runs.chat_end_owed`, true from the launch and false in the
 * transaction storing the entry that tells it (`persistence.ts`). Three entries do: the response of
 * a call that returned the run ended, the `turn_end` of the turn it woke (`run-wake.ts`), and, told
 * with no turn, its notice. A process that dies before leaves the run owed.
 *
 * A notice names the run's files and changes no ownership: `files.run_id` and `files.chat_session_id` are
 * an exclusive container pair (`chk_files_single_container`).
 */

import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  lt,
  min,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { chatSessions, files, packages, runs } from "@appstrate/db/schema";
import { activeRunStatusValues, terminalRunStatusValues } from "@appstrate/core/run-status";
import { AGENT_OUTPUT_FILE_PURPOSE } from "@appstrate/core/file-uri";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { persistNotices } from "./persistence.ts";
import type { ChatPlatformDeps } from "./platform-services.ts";
import type { RunNotice } from "./run-notice.ts";
import { noLiveTurn, STALE_MARKER_MIN_AGE_MS } from "./turn-claim.ts";

export interface ConversationRef {
  orgId: string;
  sessionId: string;
}

export interface OwedRun {
  id: string;
  packageId: string | null;
  /** Its agent's display name: an inline run's package id says nothing. */
  name: string | null;
  spaceId: string;
  status: string;
}

/** How long an end waits for a turn before its notice: past the longest a turn can hold the conversation. */
export const TURN_WAIT_MS = 3 * STALE_MARKER_MIN_AGE_MS;

const OWED_RUNS_PER_LOOK = 50;

/** Keeps the runs of one look under the limit of a transcript part: a cut list names none. */
const RUN_NAME_MAX_CHARS = 200;

type Reader = Pick<typeof db, "select">;

/** The conversation that launched a run itself, and its author; `null` for any other run. */
export async function launchingSession(
  orgId: string,
  runId: string,
): Promise<{ id: string; userId: string } | null> {
  const [session] = await db
    .select({ id: chatSessions.id, userId: chatSessions.userId })
    .from(runs)
    .innerJoin(
      chatSessions,
      and(eq(chatSessions.id, runs.originChatSessionId), eq(chatSessions.orgId, runs.orgId)),
    )
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  return session ?? null;
}

function owed(endedBefore?: Date): SQL {
  return and(
    // As the predicate of the partial index the sweep reads (`idx_runs_chat_end_owed`).
    sql`${runs.chatEndOwed}`,
    isNotNull(runs.originChatSessionId),
    inArray(runs.status, [...terminalRunStatusValues]),
    endedBefore && lt(runs.completedAt, endedBefore),
  )!;
}

export function owedRuns(
  { orgId, sessionId }: ConversationRef,
  endedBefore?: Date,
  client: Reader = db,
): Promise<OwedRun[]> {
  return client
    .select({
      id: runs.id,
      packageId: runs.packageId,
      name: sql<string | null>`left(${runs.agentName}, ${RUN_NAME_MAX_CHARS}::int)`,
      spaceId: runs.spaceId,
      status: runs.status,
    })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), eq(runs.originChatSessionId, sessionId), owed(endedBefore)))
    .orderBy(asc(runs.completedAt), asc(runs.id))
    .limit(OWED_RUNS_PER_LOOK);
}

/** The conversations no turn holds that are owed a run ended before `endedBefore`, oldest end first. */
export function owedConversations(endedBefore: Date): Promise<ConversationRef[]> {
  return db
    .select({ orgId: chatSessions.orgId, sessionId: chatSessions.id })
    .from(runs)
    .innerJoin(
      chatSessions,
      and(eq(chatSessions.id, runs.originChatSessionId), eq(chatSessions.orgId, runs.orgId)),
    )
    .where(and(noLiveTurn(), owed(endedBefore)))
    .groupBy(chatSessions.id)
    .orderBy(min(runs.completedAt));
}

export function livingRuns({ orgId, sessionId }: ConversationRef): Promise<{ id: string }[]> {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        inArray(runs.status, [...activeRunStatusValues]),
      ),
    )
    .orderBy(asc(runs.startedAt));
}

/** A run, as launching the one that continues it needs it. */
export interface AgentRun {
  id: string;
  packageId: string;
  spaceId: string;
  /** What a launch names as `version` to run what this run ran. */
  versionRef: string;
  status: string;
  /** What an inline run was composed with; absent, the run is a saved agent's. */
  inline?: InlineComposition;
}

export interface InlineComposition {
  /** Empty once the run's details were purged. */
  manifest: Record<string, unknown>;
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  connectionOverrides: Record<string, string[]> | null;
}

/**
 * The last run the conversation launched of each agent named `agent`: a saved one by its package
 * name or its full id, an inline one by its display name or the id of one of its runs' packages.
 * Each inline run has a package of its own: those of one name that continue one another are one
 * agent. Several only when two agents share the name.
 */
export async function lastAgentRuns(
  { orgId, sessionId }: ConversationRef,
  agent: string,
): Promise<AgentRun[]> {
  const named = alias(runs, "named");
  const exchange = (run: typeof runs | typeof named) =>
    sql`coalesce(${run.conversationId}, ${run.id})`;
  const key = sql`case when ${packages.ephemeral} then ${exchange(runs)} else ${runs.packageId} end`;
  const rows = await db
    .selectDistinctOn([key], {
      run: {
        id: runs.id,
        packageId: packages.id,
        spaceId: runs.spaceId,
        versionRef: runs.versionRef,
        status: runs.status,
      },
      ephemeral: packages.ephemeral,
      inline: {
        manifest: sql<Record<string, unknown>>`${packages.draftManifest}`,
        modelId: runs.modelId,
        generation: runs.generationConfigOverride,
        connectionOverrides: runs.connectionOverrides,
      },
    })
    .from(runs)
    .innerJoin(packages, eq(packages.id, runs.packageId))
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        or(
          eq(runs.packageId, agent),
          and(eq(packages.ephemeral, false), sql`split_part(${runs.packageId}, '/', 2) = ${agent}`),
          and(
            eq(packages.ephemeral, true),
            or(
              sql`lower(${runs.agentName}) = lower(${agent})`,
              exists(
                db
                  .select({ id: named.id })
                  .from(named)
                  .where(
                    and(
                      eq(named.orgId, orgId),
                      eq(named.originChatSessionId, sessionId),
                      eq(named.packageId, agent),
                      sql`lower(${named.agentName}) = lower(${runs.agentName})`,
                      eq(exchange(named), exchange(runs)),
                    ),
                  ),
              ),
            ),
          ),
        ),
      ),
    )
    .orderBy(key, desc(runs.startedAt), desc(runs.id));
  return rows.map(({ run, ephemeral, inline }) => (ephemeral ? { ...run, inline } : run));
}

/** How many runs each of `sessionIds` launched itself and are not over; one with none is absent. */
export async function livingRunCounts(
  orgId: string,
  sessionIds: readonly string[],
): Promise<Map<string, number>> {
  if (sessionIds.length === 0) return new Map();
  const rows = await db
    .select({ sessionId: runs.originChatSessionId, living: count() })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        inArray(runs.originChatSessionId, [...sessionIds]),
        inArray(runs.status, [...activeRunStatusValues]),
      ),
    )
    .groupBy(runs.originChatSessionId);
  return new Map(rows.map(({ sessionId, living }) => [sessionId!, living]));
}

async function runNotices(
  orgId: string,
  ended: readonly OwedRun[],
  client: Reader,
): Promise<RunNotice[]> {
  if (ended.length === 0) return [];
  const published = await client
    .select({ runId: files.runId, id: files.id, name: files.name, size: files.size })
    .from(files)
    .where(
      and(
        inArray(
          files.runId,
          ended.map((run) => run.id),
        ),
        eq(files.orgId, orgId),
        eq(files.purpose, AGENT_OUTPUT_FILE_PURPOSE),
      ),
    )
    .orderBy(asc(files.createdAt));
  return ended.map((run) => ({
    runId: run.id,
    spaceId: run.spaceId,
    packageId: run.packageId,
    status: run.status,
    files: published
      .filter((file) => file.runId === run.id)
      .map(({ id, name, size }) => ({ id, name, size })),
  }));
}

/** Post the notices of the runs an idle conversation is owed. Returns how many. */
export function postOwedNotices(
  transcript: ChatPlatformDeps["transcript"],
  conversation: ConversationRef,
  endedBefore?: Date,
): Promise<number> {
  return persistNotices({
    transcript,
    ...conversation,
    noticesOf: async (tx) =>
      runNotices(conversation.orgId, await owedRuns(conversation, endedBefore, tx), tx),
  });
}
