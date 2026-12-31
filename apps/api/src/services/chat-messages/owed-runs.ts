// SPDX-License-Identifier: Apache-2.0

/**
 * The runs a conversation launched: those that ended without telling it, and how it is told; those
 * still going; the last one of an agent, to continue.
 *
 * A run is OWED to the conversation that launched it from its terminal status until the
 * conversation is told its end (`runs.chat_end_owed`, true from the launch): by the response of a
 * call that returned the run ended, by the end of the message it opened (`wake.ts`), or, told with
 * no message, by its notice. A process that dies before leaves the run owed. One launched on a path
 * left behind stays owed: it is told when somebody goes on there ({@link untoldEnds}).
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
  isNull,
  lt,
  min,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { chatSessions, files, packages, runs, transcriptEntries } from "@appstrate/db/schema";
import { activeRunStatusValues, terminalRunStatusValues } from "@appstrate/core/run-status";
import { AGENT_OUTPUT_FILE_PURPOSE } from "@appstrate/core/file-uri";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { CHAT_TURN_DEADLINE_MS } from "@appstrate/core/chat-turn-metadata";
import type { NoMessageReason, RunNotice } from "@appstrate/shared-types/chat/run-notice";
import { isContinued } from "../run-answer.ts";
import { appendNotices, lockIdle, type ConversationRef } from "./conversation.ts";
import { endsTold } from "./ended-runs.ts";
import { owedCards } from "./owed-cards.ts";
import { entryOnPath, headOf, onPath, pathTo } from "./path.ts";
import { awaitsAnswer } from "./question.ts";

export interface OwedRun {
  id: string;
  packageId: string | null;
  /** Its agent's display name: an inline run's package id says nothing. */
  name: string | null;
  spaceId: string;
  status: string;
}

/**
 * How long an end, or an answered card, waits for a message before its notice: past the longest one
 * can hold it.
 */
export const MESSAGE_WAIT_MS = 3 * (CHAT_TURN_DEADLINE_MS + 60_000);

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

/** A run launched by a message of `path`; one that names no message is the conversation's. */
const launchedOn = (path: SQL): SQL =>
  sql`(${runs.originRunId} IS NULL OR ${onPath(runs.originRunId, path)})`;

const currentPath = ({ orgId, sessionId }: ConversationRef): SQL =>
  pathTo(orgId, headOf(orgId, sessionId));

function owed(endedBefore?: Date): SQL {
  return and(
    // As the predicate of the partial index the sweep reads (`idx_runs_chat_end_owed`).
    sql`${runs.chatEndOwed}`,
    isNotNull(runs.originChatSessionId),
    inArray(runs.status, [...terminalRunStatusValues]),
    endedBefore && lt(runs.completedAt, endedBefore),
  )!;
}

const owedRunColumns = {
  id: runs.id,
  packageId: runs.packageId,
  name: sql<string | null>`left(${runs.agentName}, ${RUN_NAME_MAX_CHARS}::int)`,
  spaceId: runs.spaceId,
  status: runs.status,
};

/** The runs the conversation is owed on its current path. */
export function owedRuns(
  conversation: ConversationRef,
  endedBefore?: Date,
  client: Reader = db,
): Promise<OwedRun[]> {
  const { orgId, sessionId } = conversation;
  return client
    .select(owedRunColumns)
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        owed(endedBefore),
        launchedOn(currentPath(conversation)),
      ),
    )
    .orderBy(asc(runs.completedAt), asc(runs.id))
    .limit(OWED_RUNS_PER_LOOK);
}

/**
 * The ended runs the messages up to `lastRunId` launched and whose end that path does not tell: still
 * owed, or told on another one, which went on from a message above.
 */
export async function untoldEnds(
  { orgId, sessionId }: ConversationRef,
  lastRunId: string | null,
  client: Reader = db,
): Promise<OwedRun[]> {
  if (lastRunId === null) return [];
  const path = pathTo(orgId, lastRunId);
  const ended = await client
    .select({ ...owedRunColumns, owed: runs.chatEndOwed })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        inArray(runs.status, [...terminalRunStatusValues]),
        or(onPath(runs.originRunId, path), and(isNull(runs.originRunId), runs.chatEndOwed)),
      ),
    )
    .orderBy(asc(runs.completedAt), asc(runs.id));
  if (ended.length === 0) return [];
  const naming = await client
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.chatSessionId, sessionId),
        entryOnPath(transcriptEntries, path),
        sql`${transcriptEntries.entry} ->> 'role' IS DISTINCT FROM 'assistant'`,
        // Most entries name no run: the pattern of all their ids, the costly test, is for the others.
        sql`${transcriptEntries.entry}::text LIKE '%run\\_%'`,
        sql`${transcriptEntries.entry}::text ~ ${ended.map(({ id }) => id).join("|")}`,
      ),
    );
  const told = endsTold(naming.map(({ entry }) => entry));
  return ended
    .filter((run) => run.owed || !told.has(run.id))
    .slice(-OWED_RUNS_PER_LOOK)
    .map(({ owed: _owed, ...run }) => run);
}

/**
 * The conversations no message holds that are owed a run ended before `endedBefore` on their current
 * path, oldest end first.
 */
export function owedConversations(endedBefore: Date): Promise<ConversationRef[]> {
  return (
    db
      .select({ orgId: chatSessions.orgId, sessionId: chatSessions.id })
      .from(runs)
      .innerJoin(
        chatSessions,
        and(eq(chatSessions.id, runs.originChatSessionId), eq(chatSessions.orgId, runs.orgId)),
      )
      .where(and(idleConversation, owed(endedBefore)))
      .groupBy(chatSessions.id)
      // One walk of the path per conversation, whatever the runs it is owed: those of the paths left
      // behind stay owed, and are met again at every look.
      .having(
        sql`bool_or(${runs.originRunId} IS NULL) OR array_agg(${runs.originRunId}) && ARRAY${pathTo(
          sql`${chatSessions.orgId}`,
          sql`${chatSessions.headRunId}`,
        )}`,
      )
      .orderBy(min(runs.completedAt))
  );
}

/** Those its current path launched: they are the ones it will be told of. */
export function livingRuns(conversation: ConversationRef): Promise<{ id: string }[]> {
  const { orgId, sessionId } = conversation;
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        inArray(runs.status, [...activeRunStatusValues]),
        launchedOn(currentPath(conversation)),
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
  /** The message that launched it, when it names one. */
  originRunId: string | null;
  /** What an inline run was composed with; absent, the run is a saved agent's. */
  inline?: InlineComposition;
  /** Of the last run of an agent: its others that wait for an answer, oldest first. */
  waiting?: AgentRun[];
}

export interface InlineComposition {
  /** Empty once the run's details were purged. */
  manifest: Record<string, unknown>;
  prompt: string;
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  connectionOverrides: Record<string, string[]> | null;
}

/**
 * The last run the conversation's current path launched of each agent named `agent`: a saved one by
 * its package name or its full id, an inline one by its display name or the id of one of its runs'
 * packages.
 * Each inline run has a package of its own: those of one name that continue one another are one
 * agent. Several only when two agents share the name. Each comes with its other runs that still wait
 * for an answer, launched beside it or left behind.
 */
export async function lastAgentRuns(
  conversation: ConversationRef,
  agent: string,
): Promise<AgentRun[]> {
  const { orgId, sessionId } = conversation;
  const named = alias(runs, "named");
  const exchange = (run: typeof runs | typeof named) => sql`coalesce(${run.exchangeId}, ${run.id})`;
  const key = sql`case when ${packages.ephemeral} then ${exchange(runs)} else ${runs.packageId} end`;
  // No parameter: DISTINCT ON and ORDER BY would not match.
  const waitingId = sql`case when ${runs.status} = 'input_required' and ${not(isContinued())} then ${runs.id} end`;
  const rows = await db
    .selectDistinctOn([key, waitingId], {
      agent: sql<string>`${key}`,
      waits: sql<boolean>`${waitingId} is not null`,
      lastId: sql<string>`first_value(${runs.id}) over (
        partition by ${key} order by ${runs.startedAt} desc, ${runs.id} desc)`,
      startedAt: runs.startedAt,
      run: {
        id: runs.id,
        packageId: packages.id,
        spaceId: runs.spaceId,
        versionRef: runs.versionRef,
        status: runs.status,
        originRunId: runs.originRunId,
      },
      ephemeral: packages.ephemeral,
      inline: {
        manifest: sql<Record<string, unknown>>`${packages.draftManifest}`,
        prompt: sql<string>`${packages.draftContent}`,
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
        launchedOn(currentPath(conversation)),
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
    .orderBy(key, waitingId, desc(runs.startedAt), desc(runs.id));
  const runOf = ({ run, ephemeral, inline }: (typeof rows)[number]): AgentRun =>
    ephemeral ? { ...run, inline } : run;
  // Beside the last run of an agent, only those that wait are read.
  return rows
    .filter(({ run, lastId }) => run.id === lastId)
    .map((last) => {
      const waiting = rows
        .filter(({ agent, run, waits }) => agent === last.agent && waits && run.id !== last.lastId)
        .toSorted((a, b) => +a.startedAt - +b.startedAt);
      return { ...runOf(last), ...(waiting.length > 0 && { waiting: waiting.map(runOf) }) };
    });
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

export async function runNotices(
  orgId: string,
  ended: readonly OwedRun[],
  client: Reader,
  why: NoMessageReason = {},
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
    ...why,
  }));
}

/**
 * Post the notices of the runs a conversation is owed, and one for its answered cards, with why no
 * message could be opened on them, unless a message holds it or it waits for an answer. Behind the
 * lock of its row, which a starting message's claim contends on: nobody else tells what is read as
 * owed before this commits. Returns how many.
 */
export async function postOwedNotices(
  conversation: ConversationRef,
  { endedBefore, ...why }: { endedBefore?: Date } & NoMessageReason = {},
): Promise<number> {
  const { orgId, sessionId } = conversation;
  const posted = await db.transaction(async (tx) => {
    const locked = await lockIdle(tx, conversation);
    if (!locked?.idle) return null;
    const { headRunId, userId } = locked;
    const owed = await owedRuns(conversation, endedBefore, tx);
    const cards = await owedCards(conversation, endedBefore, tx);
    if (owed.length + cards.length === 0 || (await awaitsAnswer(orgId, headRunId, tx))) return null;
    await appendNotices(
      tx,
      conversation,
      headRunId,
      await runNotices(orgId, owed, tx, why),
      cards.length > 0 ? { proposal_ids: cards, ...why } : undefined,
    );
    return { count: owed.length + Math.min(cards.length, 1), userId };
  });
  if (!posted) return 0;
  notifySessionUpdate(sessionId, orgId, posted.userId);
  return posted.count;
}
