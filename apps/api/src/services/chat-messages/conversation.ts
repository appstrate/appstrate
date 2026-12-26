// SPDX-License-Identifier: Apache-2.0

/**
 * What a message reads and moves on its conversation's row (`chat_sessions`): its settings, its
 * read marks, its title, and the runs whose end it is owed. Its entries are the runs' own
 * (`state/transcript.ts`).
 */

import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { sessionVisible, touchedSpaces } from "@appstrate/db/conversation-spaces";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { chatSessions, files, runs } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { writingOriginSpace } from "@appstrate/shared-types/chat/conversation-spaces";
import { userEntryTitleText } from "@appstrate/shared-types/chat/message-text";
import type { RunNotice } from "@appstrate/shared-types/chat/run-notice";
import type { ChatSkillSelection } from "@appstrate/shared-types/chat/skills";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import { notFound } from "../../lib/errors.ts";
import { appendTranscriptEntries, listConversationEntries } from "../state/transcript.ts";

/** A conversation: every write below names its organization. */
export interface ConversationRef {
  orgId: string;
  sessionId: string;
}

/**
 * What a message reads of its conversation at most, the newest first. Far over any model's window:
 * summaries are what keeps a conversation within it.
 */
const CONVERSATION_BYTE_LIMIT = 64 * 1024 * 1024;

/** The history a message starts from, or what was stored of it since `afterId`. */
export function readConversation(
  { orgId, sessionId }: ConversationRef,
  afterId?: number,
): Promise<{ entries: TranscriptEntry[]; complete: boolean }> {
  const source = { chatSessionId: sessionId };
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
        chatSessionId && personalSpaceId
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
 * Create the session row if it does not exist yet (idempotent). The client mints the id. The
 * `selection` (the composer's buffered skill settings) is written only by the insert: an
 * existing conversation keeps its own, changed by the skills PATCH alone. The
 * `origin` request (origin space and limit) is called ONLY when this call creates the row:
 * an existing conversation keeps its own and the request is never evaluated. A turn naming an
 * origin runs in a transaction that evaluates it once the row is known to be new (a refusal
 * rolls the row back); a turn naming none is a single statement. Returns what the turn takes
 * from the row.
 */
export async function ensureSession(
  id: string,
  orgId: string,
  userId: string,
  /**
   * The spaces its author still reads: an existing session opens only while every
   * space it touched is among them.
   */
  readable: readonly string[],
  selection?: Partial<ChatSkillSelection>,
  origin?: ConversationOriginRequest,
): Promise<Conversation> {
  // The id is client-minted, so a caller could send an id that already belongs
  // to another tenant; a plain `DO NOTHING` would leave that row intact and we'd
  // then persist a message into it. `DO UPDATE … SET id = id` is a no-op write
  // that still makes the conflicting row visible to `RETURNING`, so the insert
  // and the ownership check are ONE round trip instead of two — this sits on the
  // pre-inference path of every turn.
  //
  // `setWhere` is what keeps that round trip from writing into a row the caller
  // does not own. Without it the UPDATE ran FIRST and the ownership check
  // followed in application code, so a REFUSED cross-tenant request still
  // produced a new heap tuple, WAL, both index entries and a row-exclusive lock
  // on the victim's row. Harmless only for as long as no column value changes:
  // the day `updatedAt` gains an `$onUpdateFn` — the obvious thing to do on this
  // table — drizzle folds it into the SET clause automatically and a 404 starts
  // silently re-sorting a stranger's sidebar. With the predicate, a foreign
  // conflict updates zero rows, `RETURNING` yields nothing, and the `!row` arm
  // below already says 404. One round trip AND no write.
  //
  // 404, not 403, so we don't reveal that the id exists for someone else.
  const upsert = (client: DbOrTx) =>
    client
      .insert(chatSessions)
      .values({ id, orgId, userId, title: null, ...selection })
      .onConflictDoUpdate({
        target: chatSessions.id,
        set: { id: sql`${chatSessions.id}` },
        setWhere: and(
          eq(chatSessions.orgId, orgId),
          eq(chatSessions.userId, userId),
          sessionVisible(readable),
        ),
      })
      .returning({
        orgId: chatSessions.orgId,
        userId: chatSessions.userId,
        ...conversationColumns,
        // `xmax` is 0 on a freshly inserted tuple and set on one the conflict arm rewrote.
        created: sql<boolean>`(xmax = 0)`,
      });
  const row = origin
    ? await writingOriginSpace(() =>
        db.transaction(async (tx) => {
          const [inserted] = await upsert(tx);
          if (!inserted?.created) return inserted;
          const created = origin();
          if (!created) return inserted;
          await tx.update(chatSessions).set(created).where(eq(chatSessions.id, id));
          return { ...inserted, ...created };
        }),
      )
    : (await upsert(db))[0];
  if (!row || row.orgId !== orgId || row.userId !== userId) {
    throw notFound("Chat session not found");
  }
  const { orgId: _orgId, userId: _userId, created: _created, ...read } = row;
  return toConversation(read);
}

/** {@link ensureSession} for a message no person sent: never creates the conversation. */
export async function openSession(
  id: string,
  orgId: string,
  userId: string,
  readable: readonly string[],
): Promise<Conversation> {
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
    );
  if (!row) throw notFound("Chat session not found");
  return toConversation(row);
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
 * monotonic via GREATEST: a late write never regresses them.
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

async function conversationOwner(sessionId: string): Promise<SessionOwner | null> {
  const [owner] = await db
    .select({ orgId: chatSessions.orgId, userId: chatSessions.userId })
    .from(chatSessions)
    .where(eq(chatSessions.id, sessionId));
  return owner ?? null;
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
 * Store what opens a message: the person's own entry, with what it sets of the conversation
 * ({@link touchSession}), or the platform's. Returns its position.
 */
export async function storeOpening(
  message: ConversationRef & { runId: string },
  entry: TranscriptEntryBody,
  model: ConversationModel,
): Promise<number> {
  const position = await storeMessageEntry(message, entry, []);
  const owner =
    entry.kind === "message" && entry.role === "user"
      ? await touchSession(db, message.sessionId, "user", position, {
          title: titleFromText(userEntryTitleText(entry.parts)),
          model,
        })
      : await conversationOwner(message.sessionId);
  if (owner) notifySessionUpdate(message.sessionId, owner.orgId, owner.userId);
  return position;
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

/** The turn id a run's notice opens: one per run. */
function runNoticeTurnId(runId: string): string {
  return `run_notice_${runId}`;
}

/**
 * Append the run notices `noticesOf` finds owed to a conversation no message holds, each a turn of
 * its own, whose `turn_end` step carries it. Behind the conversation row's lock, which a starting
 * message's claim contends on: nobody else tells what it reads as owed before it commits. Returns
 * how many.
 */
export async function persistNotices(
  conversation: ConversationRef,
  noticesOf: (client: Pick<Tx, "select">) => Promise<readonly RunNotice[]>,
): Promise<number> {
  const { orgId, sessionId } = conversation;
  const written = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId)))
      .for("update");
    // Read again once locked: a claim this lock waited for has moved the head since.
    const [idle] = row
      ? await tx
          .select({ id: chatSessions.id })
          .from(chatSessions)
          .where(and(eq(chatSessions.id, sessionId), idleConversation))
      : [];
    if (!idle) return null;
    const notices = await noticesOf(tx);
    await markEndsTold(
      tx,
      conversation,
      notices.map((notice) => notice.runId),
    );
    let last: number | undefined;
    for (const notice of notices) {
      // A closed turn: a reader that finds the transcript ending on an open one takes the
      // conversation for generating. The step names no model: no model answered.
      const positions = await appendTranscriptEntries(
        { orgId },
        { chatSessionId: sessionId, turnId: runNoticeTurnId(notice.runId) },
        [
          {
            kind: "step",
            type: "turn_end",
            level: "info",
            data: { finish_reason: "stop", run_notice: notice },
          },
        ],
        tx,
      );
      last = positions.at(-1);
    }
    const owner = last === undefined ? null : await touchSession(tx, sessionId, "answer", last);
    return { posted: notices.length, owner };
  });
  if (written?.owner) notifySessionUpdate(sessionId, written.owner.orgId, written.owner.userId);
  return written?.posted ?? 0;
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
 * left alone, so the conversation keeps its place in the list. Returns the owner to signal, or
 * null when nothing was written.
 */
export async function applyGeneratedTitle(
  sessionId: string,
  expected: string | null,
  title: string,
): Promise<SessionOwner | null> {
  const [row] = await db
    .update(chatSessions)
    .set({ title })
    .where(
      and(
        eq(chatSessions.id, sessionId),
        expected === null ? isNull(chatSessions.title) : eq(chatSessions.title, expected),
      ),
    )
    .returning({ orgId: chatSessions.orgId, userId: chatSessions.userId });
  return row ?? null;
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
