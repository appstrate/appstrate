// SPDX-License-Identifier: Apache-2.0

/**
 * What a message reads and moves on its conversation's row (`chat_sessions`): its settings, its
 * read marks, its title, and the runs whose end it is owed. Its entries are the runs' own
 * (`state/transcript.ts`).
 */

import { and, asc, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { sessionVisible, touchedSpaces } from "@appstrate/db/conversation-spaces";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { chatSessions, files, runs, transcriptEntries } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import {
  QUESTION_ANSWERED_REASON,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { writingOriginSpace } from "@appstrate/shared-types/chat/conversation-spaces";
import type { ProposalNotice, RunNotice } from "@appstrate/shared-types/chat/run-notice";
import type { ChatSkillSelection } from "@appstrate/shared-types/chat/skills";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import { notFound } from "../../lib/errors.ts";
import {
  appendTranscriptEntries,
  listConversationEntries,
  RunClosedError,
} from "../state/transcript.ts";
import { NOTICE_AFTER_KEY } from "./path.ts";

/** A conversation: every write below names its organization. */
export interface ConversationRef {
  orgId: string;
  sessionId: string;
}

/**
 * The conversation's row, locked until `tx` ends, and whether no message of it runs: read again once
 * locked, since a claim the lock waited for has moved the head.
 */
export async function lockIdle(
  tx: Tx,
  { orgId, sessionId }: ConversationRef,
): Promise<{ headRunId: string | null; userId: string; idle: boolean } | null> {
  const mine = and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId));
  const [row] = await tx
    .select({ headRunId: chatSessions.headRunId, userId: chatSessions.userId })
    .from(chatSessions)
    .where(mine)
    .for("update");
  if (!row) return null;
  const idle = await tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(and(mine, idleConversation));
  return { ...row, idle: idle.length > 0 };
}

/**
 * What a message reads of its conversation at most, the newest first. Far over any model's window:
 * summaries are what keeps a conversation within it.
 */
const CONVERSATION_BYTE_LIMIT = 64 * 1024 * 1024;

/**
 * The history a message starts from: the conversation's current path, or the one up to the run `to`;
 * or what was stored of it since `afterId`.
 */
export function readConversation(
  { orgId, sessionId }: ConversationRef,
  { to, afterId }: { to?: SQL; afterId?: number } = {},
): Promise<{ entries: TranscriptEntry[]; complete: boolean }> {
  const source = { chatSessionId: sessionId, ...(to ? { to } : {}) };
  return listConversationEntries({ orgId }, source, CONVERSATION_BYTE_LIMIT, afterId);
}

/**
 * The space of the file `fileId` names in `orgId`, undefined for a missing file and for one the
 * conversation holds in the caller's personal space: that one is reached through its container,
 * not a space. A file the conversation holds in any other space names that space.
 */
export async function fileSpaceId(
  orgId: string,
  fileId: string,
  conversation: { chatSessionId: string; personalSpaceId: string | null },
): Promise<string | undefined> {
  const { chatSessionId, personalSpaceId } = conversation;
  const [row] = await db
    .select({ spaceId: files.spaceId })
    .from(files)
    .where(
      and(
        eq(files.id, fileId),
        eq(files.orgId, orgId),
        personalSpaceId
          ? or(
              isNull(files.chatSessionId),
              ne(files.chatSessionId, chatSessionId),
              ne(files.spaceId, personalSpaceId),
            )
          : undefined,
      ),
    )
    .limit(1);
  return row?.spaceId;
}

/** What a message takes from the conversation's row. */
export interface Conversation {
  selection: ChatSkillSelection;
  spaceId: string | null;
  restricted: boolean;
  /** Its touched set: origin first, then by touch time. */
  touched: string[];
  /** Its own model and settings; `null`: those of the assistant, then of the organization. */
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  headRunId: string | null;
  titled: boolean;
}

const conversationColumns = {
  skillDiscovery: chatSessions.skillDiscovery,
  pinnedSkills: chatSessions.pinnedSkills,
  spaceId: chatSessions.spaceId,
  restricted: chatSessions.restricted,
  modelId: chatSessions.modelId,
  generation: chatSessions.generation,
  headRunId: chatSessions.headRunId,
  titled: sql<boolean>`${chatSessions.title} IS NOT NULL`,
  // Read in the same round trip: the message renders what these spaces hold.
  touched: sql<string[]>`ARRAY(SELECT touched.space_id FROM ${touchedSpaces} AS touched
          ORDER BY touched.touched_at, touched.space_id)`,
};

const toConversation = ({
  skillDiscovery,
  pinnedSkills,
  ...row
}: Omit<Conversation, "selection"> & ChatSkillSelection): Conversation => ({
  ...row,
  selection: { skillDiscovery, pinnedSkills },
});

/** The origin space and limit a conversation is created with; throws the 400 for an invalid one. */
type ConversationOriginRequest = () => { spaceId: string; restricted: boolean } | undefined;

/**
 * The conversation a message is sent on, created by its first one: the client mints the id. What
 * `selection` (the composer's buffered skill settings) and `origin` (origin space and limit) say is
 * written by the creation alone: a refusal of `origin` creates nothing, and is told of a new id only.
 * One that exists is opened as {@link openSession} does, with what it holds.
 */
export async function ensureSession(
  id: string,
  orgId: string,
  userId: string,
  /** The spaces its author still reads: {@link openSession}. */
  readable: readonly string[],
  selection?: Partial<ChatSkillSelection>,
  origin?: ConversationOriginRequest,
): Promise<Conversation> {
  const existing = await findSession(id, orgId, userId, readable);
  if (existing) return existing;
  let asked: ReturnType<ConversationOriginRequest>;
  try {
    asked = origin?.();
  } catch (refusal) {
    const [taken] = await db
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(eq(chatSessions.id, id));
    if (taken) return openSession(id, orgId, userId, readable);
    throw refusal;
  }
  // No target: the id is the key of two unique indexes, and of several first messages at once one
  // may meet the other's row on the second, which a target on the first does not cover.
  const [created] = await writingOriginSpace(() =>
    db
      .insert(chatSessions)
      .values({ id, orgId, userId, title: null, ...selection, ...asked })
      .onConflictDoNothing()
      .returning(conversationColumns),
  );
  return created ? toConversation(created) : openSession(id, orgId, userId, readable);
}

/**
 * A conversation that exists, opened by its author while every space it touched is among `readable`.
 * Any other id is a 404, not a 403: who does not open it is not told that it exists.
 */
export async function openSession(
  id: string,
  orgId: string,
  userId: string,
  readable: readonly string[],
): Promise<Conversation> {
  const session = await findSession(id, orgId, userId, readable);
  if (!session) throw notFound("Chat session not found");
  return session;
}

/**
 * The row is share-locked for the read alone: a change of it under way is waited for, so a message
 * goes on from the version that comes on screen, not from the one it takes the place of.
 */
async function findSession(
  id: string,
  orgId: string,
  userId: string,
  readable: readonly string[],
): Promise<Conversation | undefined> {
  const [row] = await db
    .select(conversationColumns)
    .from(chatSessions)
    .where(
      and(
        eq(chatSessions.id, id),
        eq(chatSessions.orgId, orgId),
        eq(chatSessions.userId, userId),
        sessionVisible(readable),
      ),
    )
    .for("share");
  return row && toConversation(row);
}

/** A conversation's own model from a message on; a field left out stays as it is. */
export interface ConversationModel {
  modelId?: string;
  generation?: ModelGenerationSettings | null;
}

/** Tenant and owner of a conversation: the fan-out key `notifySessionUpdate` needs. */
interface SessionOwner {
  orgId: string;
  userId: string;
}

/**
 * Bump `updatedAt` and advance the read mark a stored entry moves: an answer advances
 * `lastAnswerEntryId` (the conversation becomes unread until its owner looks at it); the person's
 * own message advances `lastReadEntryId` (sending implies having seen the thread), titles a
 * conversation still untitled and sets the model it was sent with. Marks are transcript positions,
 * whatever their path, and monotonic via GREATEST: a late write never regresses them.
 *
 * Returns the owner (null when the row is gone) for the caller to signal once its own write is
 * committed: `notifySessionUpdate` publishes on the pooled `db`, which would announce a write a
 * transaction has not committed yet.
 */
async function touchSession(
  client: DbOrTx,
  sessionId: string,
  kind: "user" | "answer",
  position: number,
  { title = null, model = {} }: { title?: string | null; model?: ConversationModel } = {},
): Promise<SessionOwner | null> {
  const [session] = await client
    .update(chatSessions)
    .set({
      updatedAt: new Date(),
      ...(kind === "answer"
        ? {
            lastAnswerEntryId: sql`GREATEST(coalesce(${chatSessions.lastAnswerEntryId}, 0), ${position})`,
          }
        : {
            lastReadEntryId: sql`GREATEST(coalesce(${chatSessions.lastReadEntryId}, 0), ${position})`,
            // The cast pins the parameter's type when the candidate is null.
            title: sql`COALESCE(${chatSessions.title}, ${title}::text)`,
            ...model,
          }),
    })
    .where(eq(chatSessions.id, sessionId))
    .returning({ orgId: chatSessions.orgId, userId: chatSessions.userId });
  return session ?? null;
}

/** An answer is stored up to `position`: the conversation is unread until its owner looks. */
export async function recordAnswer(sessionId: string, position: number): Promise<void> {
  const owner = await touchSession(db, sessionId, "answer", position);
  if (owner) notifySessionUpdate(sessionId, owner.orgId, owner.userId);
}

/**
 * The conversation is no longer owed the end of `runIds` (`runs.chat_end_owed`), those of them it
 * launched. In the transaction storing the entry that tells them, under the conversation row's
 * lock and before the append, whose own lock is the last a transaction takes. The runs are locked
 * first, in the order whoever deletes them takes (`docs/architecture/ASSISTANT.md` § "Lock order").
 */
async function markEndsTold(
  tx: Tx,
  { orgId, sessionId }: ConversationRef,
  runIds: readonly string[],
): Promise<void> {
  const owed = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inArray(runs.id, [...runIds]),
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        eq(runs.chatEndOwed, true),
      ),
    )
    .orderBy(asc(runs.id))
    .for("no key update");
  if (owed.length === 0) return;
  await tx
    .update(runs)
    .set({ chatEndOwed: false })
    .where(
      inArray(
        runs.id,
        owed.map(({ id }) => id),
      ),
    );
}

/** {@link markEndsTold} for the runs a message was opened on, once it has answered. */
export async function tellEnds(
  conversation: ConversationRef,
  runIds: readonly string[],
): Promise<void> {
  // No lock: the message going on is the head, which keeps every other teller out.
  if (runIds.length > 0) await db.transaction((tx) => markEndsTold(tx, conversation, runIds));
}

/**
 * Whether a person opened the message whose first words are `entry`: their own message, or what they
 * answered on the card of a question.
 */
export const openedByPerson = (entry: TranscriptEntryBody): boolean =>
  entry.kind === "message"
    ? entry.role === "user"
    : entry.type === "reprompt" && entry.data.reason === QUESTION_ANSWERED_REASON;

/**
 * Store what opens a message: the person's own entry, with what it sets of the conversation
 * ({@link touchSession}), its title from `words` among them, or the platform's. Returns its position.
 * `stored`: the run the message launched was created with it (`LaunchOrigin.opening`).
 */
export async function storeOpening(
  message: ConversationRef & { runId: string; userId: string },
  entry: TranscriptEntryBody,
  { words, model, stored }: { words: string; model: ConversationModel; stored?: boolean },
): Promise<number> {
  const position = stored
    ? await openingPosition(message)
    : await storeMessageEntry(message, entry, []);
  if (openedByPerson(entry)) {
    const title = titleFromText(words);
    await touchSession(db, message.sessionId, "user", position, { title, model });
  }
  notifySessionUpdate(message.sessionId, message.orgId, message.userId);
  return position;
}

/** The position of the person's own entry; a message deleted since has none (`RunClosedError`). */
async function openingPosition({
  orgId,
  runId,
}: ConversationRef & { runId: string }): Promise<number> {
  const [opening] = await db
    .select({ id: transcriptEntries.id })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, orgId),
        eq(transcriptEntries.runId, runId),
        // What the assistant had asked is settled before it.
        sql`${transcriptEntries.entry} ->> 'role' = 'user'`,
      ),
    )
    .orderBy(asc(transcriptEntries.id))
    .limit(1);
  if (!opening) throw new RunClosedError(runId);
  return opening.id;
}

/**
 * Store one entry of a message going on, with the runs whose end it tells. Returns its position; a
 * message that ended meanwhile takes none (`RunClosedError`).
 */
export async function storeMessageEntry(
  message: ConversationRef & { runId: string },
  entry: TranscriptEntryBody,
  endedRunIds: readonly string[],
): Promise<number> {
  const scope = { orgId: message.orgId };
  const owner = { runId: message.runId, whileOpen: true } as const;
  if (endedRunIds.length === 0) {
    return (await appendTranscriptEntries(scope, owner, [entry]))[0]!;
  }
  return db.transaction(async (tx) => {
    await lockForEnds(tx, message);
    await markEndsTold(tx, message, endedRunIds);
    return (await appendTranscriptEntries(scope, owner, [entry], tx))[0]!;
  });
}

/** The locks an entry of a message takes, taken before the rows of the runs it tells the end of. */
async function lockForEnds(
  tx: Tx,
  { orgId, sessionId, runId }: ConversationRef & { runId: string },
): Promise<void> {
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)))
    .for("key share");
  await tx
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId)))
    .for("key share");
}

/**
 * Append notices to a conversation whose row `tx` holds, each a turn of its own whose `turn_end`
 * step carries it, on the path of its head `headRunId`: one per run, and one for the accepted
 * changes of settings.
 */
export async function appendNotices(
  tx: Tx,
  conversation: ConversationRef,
  headRunId: string | null,
  ended: readonly RunNotice[],
  accepted?: ProposalNotice,
): Promise<void> {
  const { orgId, sessionId } = conversation;
  const notices = [
    ...ended.map((notice) => ({
      turnId: `run_notice_${notice.runId}`,
      data: { run_notice: notice },
    })),
    ...(accepted
      ? [
          {
            turnId: `proposal_notice_${accepted.proposal_ids[0]}`,
            data: { proposal_notice: accepted },
          },
        ]
      : []),
  ];
  if (notices.length === 0) return;
  if (ended.length > 0) {
    await markEndsTold(
      tx,
      conversation,
      ended.map((notice) => notice.runId),
    );
  }
  let last = 0;
  for (const { turnId, data } of notices) {
    // A closed turn: a reader that finds the transcript ending on an open one takes the
    // conversation for generating. The step names no model: no model answered.
    const [position] = await appendTranscriptEntries(
      { orgId },
      { chatSessionId: sessionId, turnId },
      [
        {
          kind: "step",
          type: "turn_end",
          level: "info",
          data: {
            finish_reason: "stop",
            ...data,
            ...(headRunId !== null ? { [NOTICE_AFTER_KEY]: headRunId } : {}),
          },
        },
      ],
      tx,
    );
    last = position!;
  }
  await touchSession(tx, sessionId, "answer", last);
}

/** The session's current title; `undefined` when the row is gone. */
export async function readSessionTitle(sessionId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ title: chatSessions.title })
    .from(chatSessions)
    .where(eq(chatSessions.id, sessionId));
  return row ? row.title : undefined;
}

/**
 * Replace the title a session took from its first message with a generated one, only while it
 * still reads `expected`: a rename made meanwhile, by the user or anyone, stays. `updatedAt` is
 * left alone, so the conversation keeps its place in the list. Whether it was written.
 */
export async function applyGeneratedTitle(
  sessionId: string,
  expected: string | null,
  title: string,
): Promise<boolean> {
  const written = await db
    .update(chatSessions)
    .set({ title })
    .where(
      and(
        eq(chatSessions.id, sessionId),
        expected === null ? isNull(chatSessions.title) : eq(chatSessions.title, expected),
      ),
    )
    .returning({ id: chatSessions.id });
  return written.length > 0;
}

const TITLE_HEAD = 57;

/**
 * A message's text as a title; null when empty. It opens on a capital when its first word is plain
 * lowercase letters (an apostrophe included: "c'est"), optionally followed by one of
 * `, ; ! ? . …` ("quel temps" → "Quel temps"); any other first word stays as typed ("iPhone",
 * "macOS", "https://…", "node_modules", "v2"). Past 60 chars it is cut to its head plus an
 * ellipsis — on the last word boundary, unless that sits before char 30 (a short word, then a long
 * unbroken token), where the word is cut. `toUpperCase`, not the locale's: the server's locale
 * must not decide a title.
 */
export function titleFromText(raw: string): string | null {
  if (!raw) return null;
  const text = raw.replace(/^\p{Ll}(?=[\p{Ll}\p{M}'’]*[,;!?.…]?(?!\S))/u, (c) => c.toUpperCase());
  if (text.length <= 60) return toPgSafe(text);
  const head = text.slice(0, TITLE_HEAD);
  const midWord = /\S/.test(text.charAt(TITLE_HEAD)) && /\S$/.test(head);
  const boundary = head.search(/\s+\S*$/);
  const kept = midWord && boundary >= 30 ? head.slice(0, boundary) : head.trimEnd();
  // `chat_sessions.title` is text: a NUL would fail the turn's session UPDATE.
  return toPgSafe(`${kept}…`);
}
