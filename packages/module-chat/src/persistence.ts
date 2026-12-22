// SPDX-License-Identifier: Apache-2.0

/**
 * Server-authoritative chat persistence: the conversations (`chat_sessions`), the spaces they
 * touched, and what a stored transcript entry moves on them (read watermarks, title). The entries
 * themselves are the platform's transcript store (`ChatPlatformDeps.transcript`).
 */

import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { isForeignKeyViolation } from "@appstrate/db/errors";
import { db } from "@appstrate/db/client";
import {
  chatSessions,
  chatSessionSpaces,
  chatSkillStatusValues,
  files,
  runs,
  type ChatTurnChoices,
} from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { invalidRequest, notFound } from "@appstrate/core/api-errors";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { userEntryTitleText } from "./message-text.ts";
import type { UserEntryBody } from "./user-entry.ts";
import type { RunNotice } from "./run-notice.ts";
import type { ChatPlatformDeps } from "./platform-services.ts";
import { notifySessionUpdate } from "./realtime.ts";
import { markerAfterTouch, noLiveTurn } from "./turn-claim.ts";
import type { ChatSkillSelection, PinnedSkill, SkillSettingsPatch } from "./skills.ts";

/**
 * The slice of the Drizzle client the writers below use — satisfied by `db` and
 * by an open transaction handle alike, so the same helpers serve the
 * autocommit callers and the one that must run inside a transaction
 * ({@link persistNotices}).
 */
type ChatDbClient = Pick<typeof db, "select" | "insert" | "update">;
type ChatTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The touched set T of the outer `chat_sessions` row, as `(space_id, touched_at)` rows: its
 * origin space (first), then each `chat_session_spaces` row by touch time. The one
 * definition behind the list filter, the visibility rule and the DTO's `space_ids`.
 */
const touchedSpaces = sql`(
  SELECT ${chatSessions.spaceId} AS space_id, '-infinity'::timestamptz AS touched_at
    WHERE ${chatSessions.spaceId} IS NOT NULL
  UNION ALL
  SELECT ${chatSessionSpaces.spaceId}, ${chatSessionSpaces.createdAt}
    FROM ${chatSessionSpaces} WHERE ${chatSessionSpaces.sessionId} = ${chatSessions.id}
)`;

/**
 * A conversation is visible while every space of its touched set is readable: none outside
 * `readable`. One predicate for the open, the list and the turn, so none can drift from the
 * others.
 */
export function sessionVisible(readable: readonly string[]): SQL {
  const unreadable =
    readable.length === 0
      ? sql`true`
      : sql`touched.space_id NOT IN (${sql.join(
          readable.map((id) => sql`${id}`),
          sql`, `,
        )})`;
  return sql`NOT EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched WHERE ${unreadable})`;
}

/**
 * The conversations a space filter lists: those whose touched set holds `spaceId`, and
 * those whose set is empty — one that holds no space's data belongs to every filter until
 * its first act decides.
 */
export function touchedUnder(spaceId: string): SQL {
  return sql`(EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched WHERE touched.space_id = ${spaceId})
    OR NOT EXISTS (SELECT 1 FROM ${touchedSpaces} AS touched))`;
}

/** The touched set of each of `sessionIds`: origin space first, then by touch time. */
export async function touchedSpaceIds(
  sessionIds: readonly string[],
): Promise<Map<string, string[]>> {
  const touched = new Map<string, string[]>();
  if (sessionIds.length === 0) return touched;
  const rows = await db
    .select({ sessionId: chatSessions.id, spaceId: sql<string>`touched.space_id` })
    .from(chatSessions)
    .innerJoin(sql`LATERAL ${touchedSpaces} AS touched`, sql`true`)
    .where(inArray(chatSessions.id, [...sessionIds]))
    .orderBy(sql`touched.touched_at`, sql`touched.space_id`);
  for (const { sessionId, spaceId } of rows) {
    touched.set(sessionId, [...(touched.get(sessionId) ?? []), spaceId]);
  }
  return touched;
}

/**
 * Record that a conversation acted in each of `spaceIds`, BEFORE the act is dispatched: it is then
 * listed and opened only while its author reaches those spaces too. Its origin space is touched
 * by definition and recorded nowhere else. One insert for all of them; the session list is told
 * once, when the record grew, so its space line refreshes.
 */
export async function touchSessionSpaces(
  session: { id: string; orgId: string; userId: string; originSpaceId: string | null },
  spaceIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(spaceIds)].filter((id) => id !== session.originSpaceId);
  if (ids.length === 0) return;
  const inserted = await db
    .insert(chatSessionSpaces)
    .values(ids.map((spaceId) => ({ sessionId: session.id, spaceId, orgId: session.orgId })))
    .onConflictDoNothing()
    .returning({ spaceId: chatSessionSpaces.spaceId });
  if (inserted.length > 0) notifySessionUpdate(session.id, session.orgId, session.userId);
}

/**
 * Runs a write that sets a conversation's origin space, checked in the acting set before it:
 * the space deleted in between refuses the write on its foreign key, answered as the same 400
 * naming `spaceId` the check gives.
 */
export async function writingOriginSpace<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isForeignKeyViolation(error, "chat_sessions_space_id_org_id_fk")) throw error;
    throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
  }
}

/** Create a conversation with its origin space and limit (`restricted` needs the space). */
export async function createSession(input: {
  id: string;
  orgId: string;
  userId: string;
  title: string | null;
  spaceId: string | null;
  restricted: boolean;
}): Promise<typeof chatSessions.$inferSelect> {
  const insert = async () => (await db.insert(chatSessions).values(input).returning())[0]!;
  return input.spaceId === null ? insert() : writingOriginSpace(insert);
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

/** What a turn takes from the conversation row: its skill selection, origin space and limit. */
export interface TurnConversation {
  selection: ChatSkillSelection;
  spaceId: string | null;
  restricted: boolean;
  /** Its touched set: origin first, then by touch time (see {@link touchedSpaceIds}). */
  touched: string[];
}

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
): Promise<TurnConversation> {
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
  const upsert = (client: ChatDbClient) =>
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
        skillDiscovery: chatSessions.skillDiscovery,
        pinnedSkills: chatSessions.pinnedSkills,
        spaceId: chatSessions.spaceId,
        restricted: chatSessions.restricted,
        // Read in the same round trip: the turn renders what these spaces hold.
        touched: sql<string[]>`ARRAY(SELECT touched.space_id FROM ${touchedSpaces} AS touched
          ORDER BY touched.touched_at, touched.space_id)`,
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
  return {
    selection: { skillDiscovery: row.skillDiscovery, pinnedSkills: row.pinnedSkills },
    spaceId: row.spaceId,
    restricted: row.restricted,
    touched: row.touched,
  };
}

/** {@link ensureSession} for a turn no person sent: never creates the conversation. */
export async function openSession(
  id: string,
  orgId: string,
  userId: string,
  readable: readonly string[],
): Promise<TurnConversation & { turnChoices: ChatTurnChoices | null }> {
  const [row] = await db
    .select({
      turnChoices: chatSessions.turnChoices,
      skillDiscovery: chatSessions.skillDiscovery,
      pinnedSkills: chatSessions.pinnedSkills,
      spaceId: chatSessions.spaceId,
      restricted: chatSessions.restricted,
    })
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
  return {
    turnChoices: row.turnChoices,
    selection: { skillDiscovery: row.skillDiscovery, pinnedSkills: row.pinnedSkills },
    spaceId: row.spaceId,
    restricted: row.restricted,
    touched: (await touchedSpaceIds([id])).get(id) ?? [],
  };
}

/**
 * Write a session's skill settings (the skills PATCH): `pinnedSkills` replaces the set, dropping
 * the `skill_status` of every skill it no longer holds (a new pin has none until a turn evaluates
 * it). Leaves `updated_at`, so a pin never reorders the sidebar. A turn in flight keeps what it
 * read; the next one reads this. Returns the row, or undefined when it is gone.
 */
export async function updateSessionSkills(
  session: SQL,
  change: SkillSettingsPatch,
): Promise<typeof chatSessions.$inferSelect | undefined> {
  const { pin, pins } = change;
  // PostgreSQL evaluates the update against the latest locked row, including another tab's
  // committed pin changes. "C" matches the JS sort order of the ASCII package ids.
  const pinUpdate = pin?.pinned
    ? {
        pinnedSkills: sql`ARRAY(SELECT DISTINCT id COLLATE "C" FROM unnest(array_append(${chatSessions.pinnedSkills}, ${pin.id}::text)) AS ids(id) ORDER BY 1)`,
      }
    : pin
      ? {
          pinnedSkills: sql`array_remove(${chatSessions.pinnedSkills}, ${pin.id}::text)`,
          skillStatus: sql`${chatSessions.skillStatus} - ${pin.id}::text`,
        }
      : undefined;
  const [row] = await db
    .update(chatSessions)
    .set({
      skillDiscovery: change.skill_discovery,
      ...pinUpdate,
      ...(pins !== undefined && {
        pinnedSkills: pins,
        skillStatus: sql`(SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(${chatSessions.skillStatus}) WHERE key IN (SELECT jsonb_array_elements_text(${JSON.stringify(pins)}::jsonb)))`,
      }),
    })
    .where(session)
    .returning();
  return row;
}

const skillStatusEntrySchema = z.object({
  status: z.enum(chatSkillStatusValues),
  chars: z.int().nonnegative().nullable().catch(null),
});

/**
 * The pins of a session row as its DTOs carry them (`pins`); every write stores them sorted.
 * `skill_status` is jsonb, which no CHECK holds to the contract: an entry off it reads as not
 * evaluated (`null`), a `chars` that is not a non-negative integer as `null`. Here, not in
 * `skills.ts`: the narrowing needs the values at run time, which the browser-safe `skills.ts`
 * cannot import from `@appstrate/db/schema`.
 */
export function pinnedSkillsOf(row: {
  pinnedSkills: readonly string[];
  skillStatus: Readonly<Record<string, unknown>>;
}): PinnedSkill[] {
  return row.pinnedSkills.map((id) => {
    const entry = skillStatusEntrySchema.safeParse(row.skillStatus[id]);
    return entry.success ? { id, ...entry.data } : { id, status: null, chars: null };
  });
}

/** Tenant + owner of a session — the fan-out key `notifySessionUpdate` needs. */
interface SessionOwner {
  orgId: string;
  userId: string;
}

/**
 * Bump `updatedAt`, record what a message `sent` (its title, if the session is still untitled, and
 * its choices, which the turns the conversation wakes run with), and advance the read-state watermark a
 * stored entry moves: an answer advances `lastAnswerEntryId` (the session becomes unread until its
 * owner looks at it), the person's own message advances `lastReadEntryId` (sending implies having
 * seen the thread). Watermarks are transcript positions, monotonic via GREATEST: a late write never
 * regresses them. The title is `COALESCE(title, <candidate>)`, so a first message titles the
 * session in the statement that records it and never overwrites a title already there.
 *
 * Returns the owner (null when the row is gone) for the caller to signal once its own write is
 * committed: `notifySessionUpdate` publishes on the pooled `db`, which would announce a write a
 * transaction has not committed yet.
 */
async function touchSession(
  client: ChatDbClient,
  sessionId: string,
  kind: "user" | "answer",
  position: number,
  sent?: { title: string | null; choices: ChatTurnChoices },
): Promise<SessionOwner | null> {
  const [session] = await client
    .update(chatSessions)
    .set({
      updatedAt: new Date(),
      activeStreamId: markerAfterTouch(),
      ...(kind === "answer"
        ? {
            lastAnswerEntryId: sql`GREATEST(coalesce(${chatSessions.lastAnswerEntryId}, 0), ${position})`,
          }
        : {
            lastReadEntryId: sql`GREATEST(coalesce(${chatSessions.lastReadEntryId}, 0), ${position})`,
          }),
      ...(sent && {
        // The cast pins the parameter's type when the candidate is null.
        title: sql`COALESCE(${chatSessions.title}, ${sent.title}::text)`,
        turnChoices: sent.choices,
      }),
    })
    .where(eq(chatSessions.id, sessionId))
    .returning({ orgId: chatSessions.orgId, userId: chatSessions.userId });
  return session ?? null;
}

/**
 * Store the person's message of a claimed turn as its `user` entry, and record it on the session
 * (read watermark, title, choices). Returns the entry's position.
 */
export async function storeUserEntry(
  transcript: ChatPlatformDeps["transcript"],
  input: {
    orgId: string;
    sessionId: string;
    turnId: string;
    entry: UserEntryBody;
    choices: ChatTurnChoices;
  },
): Promise<number> {
  const [position] = await transcript.append(
    input.orgId,
    { chatSessionId: input.sessionId, turnId: input.turnId },
    [input.entry],
  );
  const owner = await touchSession(db, input.sessionId, "user", position!, {
    title: titleFromText(userEntryTitleText(input.entry.parts)),
    choices: input.choices,
  });
  if (owner) notifySessionUpdate(input.sessionId, owner.orgId, owner.userId);
  return position!;
}

/** A turn's answer is stored up to `position`: the session is unread until its owner looks. */
export async function recordAnswer(sessionId: string, position: number): Promise<void> {
  const owner = await touchSession(db, sessionId, "answer", position);
  if (owner) notifySessionUpdate(sessionId, owner.orgId, owner.userId);
}

/**
 * The conversation is no longer owed the end of `runIds` (`runs.chat_end_owed`), those of them it
 * launched. In the transaction storing the entry that tells them, under the conversation row's
 * lock and before the append, whose own lock is the last a transaction takes.
 */
async function markEndsTold(
  tx: ChatTx,
  { orgId, sessionId }: { orgId: string; sessionId: string },
  runIds: readonly string[],
): Promise<void> {
  await tx
    .update(runs)
    .set({ chatEndOwed: false })
    .where(
      and(
        inArray(runs.id, [...runIds]),
        eq(runs.orgId, orgId),
        eq(runs.originChatSessionId, sessionId),
        eq(runs.chatEndOwed, true),
      ),
    );
}

/** Store one entry of a turn, with the runs whose end it tells. Returns its position. */
export async function storeTurnEntry(
  transcript: ChatPlatformDeps["transcript"],
  turn: { orgId: string; sessionId: string; turnId: string },
  entry: TranscriptEntryBody,
  endedRunIds: readonly string[],
): Promise<number> {
  const { orgId, sessionId, turnId } = turn;
  const append = async (tx?: ChatTx) =>
    (await transcript.append(orgId, { chatSessionId: sessionId, turnId }, [entry], tx))[0]!;
  if (endedRunIds.length === 0) return append();
  return db.transaction(async (tx) => {
    await tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId)))
      .for("key share");
    await markEndsTold(tx, turn, endedRunIds);
    return append(tx);
  });
}

/** The turn id a run's notice opens: one per run. */
export function runNoticeTurnId(runId: string): string {
  return `run_notice_${runId}`;
}

/**
 * `write` behind the conversation row's lock, which a starting turn's claim contends on, if `holds`
 * is true of the row: nobody else tells what it reads as owed before it commits.
 */
async function behindSession<T>(
  { orgId, sessionId }: { orgId: string; sessionId: string },
  holds: SQL,
  write: (tx: ChatTx, userId: string) => Promise<T>,
): Promise<T | undefined> {
  return db.transaction(async (tx) => {
    const [held] = await tx
      .select({ userId: chatSessions.userId })
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.orgId, orgId), holds))
      .limit(1)
      .for("update");
    return held && write(tx, held.userId);
  });
}

/**
 * Append the run notices `noticesOf` finds owed (`run-reconcile.ts`) to a conversation no live turn
 * holds, each a turn of its own, whose `turn_end` step carries it (`run-notice.ts`). Returns how many.
 */
export async function persistNotices(input: {
  transcript: ChatPlatformDeps["transcript"];
  sessionId: string;
  orgId: string;
  noticesOf: (client: Pick<typeof db, "select">) => Promise<readonly RunNotice[]>;
}): Promise<number> {
  const { transcript, sessionId, orgId, noticesOf } = input;
  const written = await behindSession(input, noLiveTurn(), async (tx) => {
    const notices = await noticesOf(tx);
    await markEndsTold(
      tx,
      input,
      notices.map((notice) => notice.runId),
    );
    let last: number | undefined;
    for (const notice of notices) {
      // A closed turn: a reader that finds the transcript ending on an open one takes the
      // conversation for generating. The step names no model: no model answered.
      const positions = await transcript.append(
        orgId,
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

/** Append the prompt of a turn ended runs start. No position once another turn took over. */
export async function storeWakePrompt(input: {
  transcript: ChatPlatformDeps["transcript"];
  sessionId: string;
  orgId: string;
  turnId: string;
  prompt: Extract<TranscriptEntryBody, { kind: "step" }>;
}): Promise<number | undefined> {
  const { transcript, sessionId, orgId, turnId, prompt } = input;
  const holds = eq(chatSessions.activeStreamId, turnId);
  const stored = await behindSession(input, holds, async (tx, userId) => {
    const [position] = await transcript.append(
      orgId,
      { chatSessionId: sessionId, turnId },
      [prompt],
      tx,
    );
    return { position, userId };
  });
  if (stored) notifySessionUpdate(sessionId, orgId, stored.userId);
  return stored?.position;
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
