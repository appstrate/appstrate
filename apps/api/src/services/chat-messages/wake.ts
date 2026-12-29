// SPDX-License-Identifier: Apache-2.0

/**
 * The messages the platform opens: when a run a conversation launched ends, or when the person
 * answers a change of settings their assistant proposed, the assistant is told and carries on.
 * Nothing is queued: what is owed is read from the runs and the cards (`owed-runs.ts`,
 * `owed-cards.ts`) by the run's terminal event or the answer, by the end of every message, and by a
 * sweep for what a process died before telling.
 *
 * Such a message is the conversation's author's, with the rights they have now, the choices and the
 * role preview of the last message they sent. It holds the conversation before it lists what is owed
 * ({@link owedOpening}): several ends and cards, or several instances seeing one, make one message. A
 * refusal that may pass leaves them owed, up to {@link MESSAGE_WAIT_MS}; any other posts their
 * notices, which say why.
 *
 * Nothing is told while the conversation waits for the person's answer to a question: their next
 * message tells it. Nor to a path left behind, which the runs launched on it are told on once
 * somebody writes there again.
 */

import { and, eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { withAssistant } from "@appstrate/db/conversation-spaces";
import {
  chatSessions,
  type RunMessageChoices,
  type RunPlatformCeiling,
} from "@appstrate/db/schema";
import { ApiError } from "@appstrate/core/api-errors";
import type { StartRunClientOptions } from "@appstrate/core/start-run-client";
import {
  fitTranscriptEntry,
  PROPOSAL_ANSWERED_REASON,
  QUESTION_ANSWERED_REASON,
  RUNS_ENDED_REASON,
} from "@appstrate/core/transcript";
import { readableSpaceIds } from "@appstrate/shared-types/chat/conversation-spaces";
import type { NoMessageReason } from "@appstrate/shared-types/chat/run-notice";
import { conflict } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { startPeriodicJob, type PeriodicJob } from "../../lib/periodic-job.ts";
import { isShuttingDown } from "../../middleware/shutdown-gate.ts";
import { trackAudit } from "../audit.ts";
import { whenRunCapacityReady } from "../orchestrator/agent-runtime-readiness.ts";
import { authorNow } from "./author.ts";
import { openSession, type ConversationRef } from "./conversation.ts";
import { endedRunsReport, runsClient } from "./ended-runs.ts";
import { launchMessage, type MessageLaunch, type StartedMessage } from "./launch.ts";
import { refusedIntegration } from "./message-tools.ts";
import { conversationsOwedCards, owedCards } from "./owed-cards.ts";
import {
  livingRuns,
  MESSAGE_WAIT_MS,
  owedConversations,
  owedRuns,
  postOwedNotices,
} from "./owed-runs.ts";
import { awaitsAnswer } from "./question.ts";

/** Messages the platform opens in a row with none from a person: bounds a model that always relaunches. */
export const MAX_OPENED_IN_A_ROW = 10;

/** How often what nobody told is looked for, and the age that leaves the event its chance. */
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_MIN_AGE_MS = 30_000;

/** What an answered card is told with: the platform part of the same message says which, and how. */
const ANSWERED =
  "The user answered a change of your settings that you proposed: your context above says what they " +
  "decided. What they accepted holds from this message on: you have the tools it gives you, unless " +
  "you are told that their integration is missing, and a schedule does its work at its own time, " +
  "not now. What they refused stays as it was: go on without it.";

/**
 * What opens a message the conversation is held for: the results of the runs it is owed, and the
 * cards answered by `now`, when the message was written.
 */
export async function owedOpening(
  conversation: ConversationRef,
  client: StartRunClientOptions,
  { now = new Date(), readsTimeoutMs }: { now?: Date; readsTimeoutMs?: number } = {},
) {
  const [ended, cards] = await Promise.all([owedRuns(conversation), owedCards(conversation, now)]);
  if (ended.length + cards.length === 0) {
    throw conflict("chat_turn_in_flight", "Another turn told the conversation what it was owed.");
  }
  const [living, report] = await Promise.all([
    livingRuns(conversation),
    ended.length > 0 ? endedRunsReport(ended, client, readsTimeoutMs) : undefined,
  ]);
  const others =
    living.length === 0
      ? ended.length > 0 && "None of your runs is still going."
      : `Still going, and told to you the same way when they end: ${living.map((run) => run.id).join(", ")}. If the next step needs them, end your turn now: a run launched now cannot wait for them.`;
  return {
    entry: fitTranscriptEntry({
      kind: "step",
      type: "reprompt",
      level: "info",
      data: {
        text: [
          report,
          cards.length > 0 && ANSWERED,
          [
            `The platform wrote this, not the user${ended.length > 0 ? ", who already sees that each run ended and its files" : ""}.`,
            others,
            "Carry on with what the user asked, or give them the outcome if nothing is left to do.",
          ]
            .filter(Boolean)
            .join(" "),
        ]
          .filter(Boolean)
          .join("\n\n"),
        ...(ended.length > 0
          ? {
              reason: RUNS_ENDED_REASON,
              runs: ended.map(({ id, packageId, name, status }) => ({
                id,
                packageId,
                name,
                status,
              })),
            }
          : { reason: PROPOSAL_ANSWERED_REASON }),
        ...(cards.length > 0 ? { answered: true } : {}),
      },
    }).entry as Extract<ReturnType<typeof fitTranscriptEntry>["entry"], { kind: "step" }>,
    toldRunIds: ended.map((run) => run.id),
  };
}

interface LastMessages {
  /** What the last message was sent with, and the role preview it was written under. */
  choices: Omit<RunMessageChoices, "pins">;
  viewAs: string | undefined;
  /** How many the platform opened since a person last wrote, or answered a change of settings. */
  opened: number;
}

/** The end of the current path, back to the last message a person sent, or opened by answering. */
async function lastMessages({ orgId, sessionId }: ConversationRef): Promise<LastMessages> {
  const entryOf = (predicate: ReturnType<typeof sql>) =>
    sql`EXISTS (SELECT 1 FROM transcript_entries e
      WHERE e.run_id = chain.id AND e.org_id = ${orgId} AND ${predicate})`;
  const reprompted = (said: ReturnType<typeof sql>) =>
    sql`(e.kind = 'step' AND e.entry ->> 'type' = 'reprompt' AND ${said})`;
  const reason = sql`e.entry -> 'data' ->> 'reason'`;
  const rows = toRows<{
    choices: RunMessageChoices | null;
    ceiling: RunPlatformCeiling | null;
    by_person: boolean;
    by_platform: boolean;
  }>(
    await db.execute(sql`
      WITH RECURSIVE chain AS (
        SELECT r.id, r.previous_run_id, r.message_choices, r.platform_ceiling, 1 AS position
        FROM chat_sessions s JOIN runs r ON r.id = s.head_run_id
        WHERE s.id = ${sessionId} AND s.org_id = ${orgId} AND r.message_session_id = s.id
        UNION ALL
        SELECT r.id, r.previous_run_id, r.message_choices, r.platform_ceiling, chain.position + 1
        FROM chain JOIN runs r ON r.id = chain.previous_run_id
        WHERE r.message_session_id = ${sessionId} AND chain.position <= ${MAX_OPENED_IN_A_ROW}
      )
      SELECT chain.message_choices AS choices, chain.platform_ceiling AS ceiling,
        ${entryOf(sql`((e.kind = 'message' AND e.entry ->> 'role' = 'user')
          OR ${reprompted(sql`(${reason} = ${QUESTION_ANSWERED_REASON}
            OR e.entry -> 'data' ->> 'answered' = 'true')`)})`)} AS by_person,
        ${entryOf(reprompted(sql`${reason} = ${RUNS_ENDED_REASON}`))} AS by_platform
      FROM chain ORDER BY chain.position`),
  );
  const person = rows.findIndex((row) => row.by_person);
  const sent = rows.find((row) => row.choices !== null);
  const { pins: _pins, ...choices } = sent?.choices ?? {};
  return {
    choices,
    viewAs: sent?.ceiling?.viewAs,
    opened: rows.slice(0, person < 0 ? undefined : person).filter((row) => row.by_platform).length,
  };
}

interface Refusal {
  status: number;
  code?: string;
  /** Why what is owed is told without a message; absent for a refusal that may pass. */
  why?: NoMessageReason;
}

/** Conflicts with another message or send: the same launch passes a moment later. */
const PASSING_CONFLICTS: readonly string[] = ["chat_turn_in_flight", "chat_turn_scope_changed"];

/** No request is judged here: what is refused is the author's rights, their integrations or model. */
function refusalOf(err: unknown): Refusal {
  if (!(err instanceof ApiError)) return { status: 500, code: String(err) };
  const { status, code } = err;
  if (status === 429 || status >= 500 || PASSING_CONFLICTS.includes(code)) return { status, code };
  const integration = refusedIntegration(err);
  if (integration) {
    return { status, code, why: { reason: "integration_unavailable", integration } };
  }
  return {
    status,
    code,
    why: { reason: status === 403 || status === 404 ? "chat_not_allowed" : "no_model" },
  };
}

async function openMessage(
  conversation: ConversationRef,
  launch: typeof launchMessage,
): Promise<{ refusal?: Refusal; started?: StartedMessage }> {
  const { orgId, sessionId } = conversation;
  const [session] = await db
    .select({ userId: chatSessions.userId, headRunId: chatSessions.headRunId })
    .from(chatSessions)
    .where(
      and(
        eq(chatSessions.id, sessionId),
        eq(chatSessions.orgId, orgId),
        withAssistant,
        idleConversation,
      ),
    );
  if (!session) return {};
  const [ended, cards] = await Promise.all([owedRuns(conversation), owedCards(conversation)]);
  if (ended.length + cards.length === 0) return {};
  if (await awaitsAnswer(orgId, session.headRunId)) return {};
  const { choices, viewAs, opened } = await lastMessages(conversation);
  if (cards.length === 0 && opened >= MAX_OPENED_IN_A_ROW)
    return { refusal: { status: 403, why: { reason: "too_many" } } };

  let launched: MessageLaunch;
  try {
    const author = await authorNow(orgId, session.userId, viewAs);
    if (!author) return { refusal: { status: 403, why: { reason: "author_left" } } };
    launched = await launch({
      author,
      chatSessionId: sessionId,
      // The head as first read: the choices are those of the messages up to it.
      conversation: openSession(
        sessionId,
        orgId,
        session.userId,
        readableSpaceIds(author.reachable),
      ).then((read) => ({ ...read, headRunId: session.headRunId })),
      choices,
      model: {},
      opening: (authorization, now) =>
        owedOpening(conversation, runsClient(orgId, authorization), { now }),
    });
  } catch (err) {
    return { refusal: refusalOf(err) };
  }
  if ("rejection" in launched) {
    const { status = 403, code } = launched.rejection;
    return { refusal: { status, code, why: { reason: "usage_refused" } } };
  }
  return "started" in launched ? launched : {};
}

const waitedTooLong = () => new Date(Date.now() - MESSAGE_WAIT_MS);

/**
 * `tell`, unless this process is stopping, its failure logged: what is owed stays so. Tracked, for
 * the answer or the run's end that asks for it does not wait: it may create the author's assistant.
 */
async function telling<T>(
  conversation: ConversationRef,
  tell: () => Promise<T>,
): Promise<T | undefined> {
  if (isShuttingDown()) return undefined;
  return trackAudit(
    tell().catch((err: unknown) => {
      logger.warn("chat: telling what a conversation is owed failed", {
        ...conversation,
        err: String(err),
      });
      return undefined;
    }),
  );
}

/**
 * Tell a conversation the ended runs and the answered cards it is owed, in a message on them. Never
 * throws. Resolves once the message has started, or to the refusal of one that could not.
 */
export function wakeConversation(
  conversation: ConversationRef,
  launch: typeof launchMessage = launchMessage,
): Promise<Refusal | undefined> {
  return telling(conversation, async () => {
    const { refusal, started } = await openMessage(conversation, launch);
    if (started) void messageEnded(conversation, started);
    if (!refusal) return undefined;
    const posted = await postOwedNotices(
      conversation,
      refusal.why ?? { endedBefore: waitedTooLong() },
    );
    if (posted > 0) {
      logger.info("chat: told by notices, with no message", { ...conversation, posted, refusal });
    }
    return refusal;
  });
}

/**
 * Once a message is answered: tells the conversation the runs that ended and the cards answered
 * meanwhile. A person who stopped it gets no other at once: their notices tell the runs, their next
 * message the cards.
 */
export async function messageEnded(
  conversation: ConversationRef,
  { ended, signal }: Pick<StartedMessage, "ended" | "signal">,
): Promise<void> {
  await ended;
  if (signal.aborted) await noticeOwed(conversation);
  else await wakeConversation(conversation);
}

/** Tell it what it is owed since before `endedBefore`, or all of it, by notices alone. Never throws. */
function noticeOwed(
  conversation: ConversationRef,
  endedBefore?: Date,
): Promise<number | undefined> {
  return telling(conversation, () => postOwedNotices(conversation, { endedBefore }));
}

/** Once a message is refused for capacity, no other is tried: the seats left are people's. */
export async function sweepOwedConversations(
  endedBefore = new Date(Date.now() - SWEEP_MIN_AGE_MS),
  launch: typeof launchMessage = launchMessage,
): Promise<void> {
  let full = false;
  const [runsOwed, cardsOwed] = await Promise.all([
    owedConversations(endedBefore),
    conversationsOwedCards(endedBefore),
  ]);
  const listed = new Set(runsOwed.map(({ sessionId }) => sessionId));
  for (const conversation of [
    ...runsOwed,
    ...cardsOwed.filter(({ sessionId }) => !listed.has(sessionId)),
  ]) {
    if (full) {
      await noticeOwed(conversation, waitedTooLong());
      continue;
    }
    const refusal = await wakeConversation(conversation, launch);
    full = refusal?.code === "chat_capacity";
  }
}

/**
 * The first pass takes them of any age: a process that stops tells nobody those of its last
 * seconds, and their conversations have waited for this one to start.
 */
function sweepJob(): PeriodicJob {
  let minAgeMs = 0;
  return {
    name: "chat-owed-runs",
    everyMs: SWEEP_INTERVAL_MS,
    runAtStart: true,
    run: () => {
      const endedBefore = new Date(Date.now() - minAgeMs);
      minAgeMs = SWEEP_MIN_AGE_MS;
      return sweepOwedConversations(endedBefore);
    },
  };
}

/** Look for what nobody told, from the moment this process launches runs until it stops. */
export function startWakes(): void {
  void whenRunCapacityReady().then(() => startPeriodicJob(sweepJob()));
}
