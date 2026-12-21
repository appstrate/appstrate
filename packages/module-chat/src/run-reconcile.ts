// SPDX-License-Identifier: Apache-2.0

/**
 * The runs a conversation launched that ended without telling it, and how it is told.
 *
 * A run is OWED to the conversation that launched it (`runs.origin_chat_session_id`) from its
 * terminal status until its transcript tells it: a call returned it ended, a turn it woke
 * (`run-wake.ts`) closed, or, told with no turn, its notice was posted. Nothing else is stored: an
 * end no process handled, or whose turn died with its process, is still owed.
 *
 * A notice is a MESSAGE, not a change of ownership: `files.run_id` and `files.chat_session_id` are
 * an exclusive container pair (`chk_files_single_container`).
 */

import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  min,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { chatSessions, files, runs, transcriptEntries } from "@appstrate/db/schema";
import {
  activeRunStatusValues,
  terminalRunStatusValues,
  type TerminalRunStatus,
} from "@appstrate/core/run-status";
import { AGENT_OUTPUT_FILE_PURPOSE, fileUri } from "@appstrate/core/file-uri";
import { runPath } from "@appstrate/core/dashboard-addresses";
import { persistNotices, runNoticeTurnId, type RunNotice } from "./persistence.ts";
import type { ChatPlatformDeps } from "./platform-services.ts";
import { noLiveTurn, STALE_MARKER_MIN_AGE_MS } from "./turn-claim.ts";
import { UNNAMED_FILE } from "./ui/run-events.ts";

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

/** How long an ended run stays owed: several times the longest a turn can hold a conversation. */
export const OWED_WINDOW_MS = 6 * STALE_MARKER_MIN_AGE_MS;

/** How long an end waits for a turn before its notice: past the longest hold, half the window left. */
export const TURN_WAIT_MS = OWED_WINDOW_MS / 2;

const OWED_RUNS_PER_LOOK = 50;

/** Keeps the runs of one look under the limit of a transcript part: a cut list tells none. */
const RUN_NAME_MAX_CHARS = 200;

export const RUNS_ENDED_REASON = "runs_ended";

/** What follows the id in the JSON of an ended run (a Postgres pattern). */
const ENDED_STATUS = `",[^{}]*"status":"(${terminalRunStatusValues.join("|")})"`;

type Reader = Pick<typeof db, "select">;

export async function launchingSession(orgId: string, runId: string): Promise<string | null> {
  const [run] = await db
    .select({ sessionId: runs.originChatSessionId })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  return run?.sessionId ?? null;
}

const closing = alias(transcriptEntries, "closing");

function owed(endedBefore?: Date): SQL {
  const told = db
    .select({ id: transcriptEntries.id })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, runs.orgId),
        eq(transcriptEntries.chatSessionId, runs.originChatSessionId),
        or(
          eq(transcriptEntries.turnId, sql`'run_notice_' || ${runs.id}`),
          // A woken turn opened on it and closed, on an error included. One still live is not asked
          // about: every reader waits for it, by its claim or `noLiveTurn`.
          and(
            sql`${transcriptEntries.entry} @> jsonb_build_object('type', 'reprompt', 'data', jsonb_build_object('reason', ${RUNS_ENDED_REASON}::text, 'runs', jsonb_build_array(jsonb_build_object('id', ${runs.id}))))`,
            exists(
              db
                .select({ id: closing.id })
                .from(closing)
                .where(
                  and(
                    eq(closing.orgId, transcriptEntries.orgId),
                    eq(closing.chatSessionId, transcriptEntries.chatSessionId),
                    eq(closing.turnId, transcriptEntries.turnId),
                    sql`${closing.entry} @> '{"type":"turn_end"}'`,
                  ),
                ),
            ),
          ),
          // The call that launched it answered this run, `done: true` (some models reuse a call's
          // id). The payload is JSON text inside the stored response, so its own keys read
          // `\"done\":true` in the entry's text; a deeper one, in the result, is escaped once more.
          and(
            sql`${transcriptEntries.entry} @> jsonb_build_object('role', 'tool', 'parts', jsonb_build_array(jsonb_build_object('id', ${runs.originToolCallId})))`,
            sql`strpos(${transcriptEntries.entry}::text, ${'\\"id\\":\\"'} || ${runs.id} || ${'\\"'}) > 0`,
            sql`strpos(${transcriptEntries.entry}::text, ${'\\"done\\":true'}) > 0`,
          ),
          // An operation answered the run itself, ended: `getRun` read it, or `cancelRun` did it.
          // Matched as a prefix: a response the store cut is no JSON, its `status` still there.
          sql`${transcriptEntries.entry} #>> '{parts,0,response,content,0,text}' ~ ('^\\{"status":200,"body":\\{"id":"' || ${runs.id} || ${ENDED_STATUS})`,
        ),
      ),
    );
  return and(
    inArray(runs.status, [...terminalRunStatusValues]),
    gt(runs.completedAt, new Date(Date.now() - OWED_WINDOW_MS)),
    endedBefore ? sql`${runs.completedAt} < ${endedBefore.toISOString()}::timestamptz` : undefined,
    notExists(told),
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
  return (
    db
      .select({ orgId: chatSessions.orgId, sessionId: chatSessions.id })
      .from(runs)
      .innerJoin(
        chatSessions,
        and(eq(chatSessions.id, runs.originChatSessionId), eq(chatSessions.orgId, runs.orgId)),
      )
      // Implied by the join, stated for the planner: the partial index carries it.
      .where(and(isNotNull(runs.originChatSessionId), noLiveTurn(), owed(endedBefore)))
      .groupBy(chatSessions.id)
      .orderBy(min(runs.completedAt))
  );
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

/** One file named in the notice. */
interface NoticedFile {
  id: string;
  name: string;
  size: number;
}

/** Display ceiling for a file name inside the notice. */
const NOTICE_NAME_MAX_CHARS = 80;

/**
 * Render an agent-chosen file name safely inside the notice.
 *
 * The name is UNTRUSTED: a sub-agent processing injected third-party content
 * picks it, and `sanitizeFilename` only strips path separators and control
 * characters (truncating at 255), so arbitrary prose survives. This notice is
 * stored as an assistant message and replayed to the model on the next
 * turn, so an unquoted name would let a file name become text the orchestrator
 * reads back as its OWN prior statement — prompt injection with the assistant's
 * authority. File names already reach the model through `start_run`'s
 * `files` list, but that is a tool result, not the assistant channel.
 *
 * Two defences: a hard length cap well under `sanitizeFilename`'s 255, and a
 * code span. Backticks in the name are stripped rather than escaped — a name is
 * a label here, not markup, and stripping cannot be undone by nesting.
 */
function renderNoticeName(name: string): string {
  const flattened = name.replace(/[`\r\n]+/g, " ").trim();
  const clipped =
    flattened.length > NOTICE_NAME_MAX_CHARS
      ? `${flattened.slice(0, NOTICE_NAME_MAX_CHARS - 1)}…`
      : flattened;
  return `\`${clipped || UNNAMED_FILE}\``;
}

/** How the run ended, in the words of its line (`run.status.*` of the chat's locale). */
const STATUS_TEXT: Record<string, string> = {
  success: "Complété",
  failed: "Échec",
  timeout: "Expiré",
  cancelled: "Annulé",
} satisfies Record<TerminalRunStatus, string>;

/**
 * The user-facing notice (French — this product's UI language, matching
 * `turnDeadlineNoticeText`): that the run ended, by its agent, linked to its page, and the files it
 * published. The agent's name is a plain token: a package id is two slugs, which hold no prose, and
 * a code span would show its backticks in the link.
 */
export function runNoticeText(input: {
  runId: string;
  packageId: string | null;
  status: string;
  files: readonly NoticedFile[];
  /** The run's space and its organization's id (stored text: a slug rename keeps it working). */
  runPage: { orgId: string; spaceId: string };
}): string {
  // The notice is persisted text in the transcript: no host is at hand to build the link.
  const href = input.packageId
    ? runPath(
        { org: input.runPage.orgId, space: input.runPage.spaceId },
        input.packageId,
        input.runId,
      )
    : undefined;
  const label = href ? `[${input.packageId}](${href})` : `\`${input.runId}\``;
  const ended = `📦 Le run ${label} est terminé : ${STATUS_TEXT[input.status] ?? input.status}.`;
  if (input.files.length === 0) return ended;
  const lines = input.files.map(
    (file) => `- ${renderNoticeName(file.name)} (${file.size} o) — \`${fileUri(file.id)}\``,
  );
  return `${ended} Fichiers produits, conservés :\n\n${lines.join("\n")}`;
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
    turnId: runNoticeTurnId(run.id),
    text: runNoticeText({
      runId: run.id,
      packageId: run.packageId,
      status: run.status,
      files: published.filter((file) => file.runId === run.id),
      runPage: { orgId, spaceId: run.spaceId },
    }),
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
