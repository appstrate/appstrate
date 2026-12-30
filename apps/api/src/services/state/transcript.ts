// SPDX-License-Identifier: Apache-2.0

/**
 * The transcript store (`transcript_entries`): one row per settled entry, appended, owned by a
 * run or a conversation. A run is one turn, whose id is the run id; a message is a turn of its
 * conversation.
 */

import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  not,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { chatSessions, files, packages, runs, transcriptEntries } from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import type { RecordedMessage } from "@appstrate/core/agent-message";
import {
  boundToolResult,
  DEFAULT_TOOL_RESULT_BYTE_LIMIT,
  isTruncationMarker,
} from "@appstrate/core/bounded-content";
import { extractFileIds, fileUri } from "@appstrate/core/file-uri";
import { isPlainObject } from "@appstrate/core/safe-json";
import {
  boundTranscriptEntry,
  fitConversationEntry,
  fitTranscriptEntry,
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { runNamed, sendTogether, failureMessage, type DbOrTx } from "../../lib/db-helpers.ts";
import { readsAgentContent } from "../../lib/permissions.ts";
import type { OrgScope, SpaceScope } from "../../lib/scope.ts";
import { logger } from "../../lib/logger.ts";
import { isChatMessage } from "../chat-messages/is-chat-message.ts";
import { entryOnPath, headMoved, headOf, onPath, pathTo } from "../chat-messages/path.ts";

export type TranscriptStep = Extract<TranscriptEntryBody, { kind: "step" }>;

/**
 * Who an entry belongs to: a run (its one turn), or a conversation's turn. `whileOpen`: refused
 * once the run has ended ({@link RunClosedError}), whoever ended it. `messageSessionId`: the run's own,
 * from a caller whose transaction holds its row, which is then not read again.
 */
export type TranscriptOwner =
  | { runId: string; whileOpen?: true }
  | { runId: string; messageSessionId: string | null }
  | { chatSessionId: string; turnId: string };

/** An entry handed after its run ended, by a loop that did not know it yet. */
export class RunClosedError extends Error {
  constructor(runId: string) {
    super(`Run ${runId} has ended: its transcript takes no more entries`);
    this.name = "RunClosedError";
  }
}

/** Whose entries a read lists: a run's, or those of a conversation's current path. */
export type TranscriptReadOwner = { runId: string } | { chatSessionId: string };

/** A `warning` step: `{ message, code, ...details }`. */
export function warningStep(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  level: "info" | "warn" = "warn",
): TranscriptStep {
  return transcriptStep("warning", level, { message, code, ...details });
}

/** The step that takes the place of a run event the platform could not store. */
export function eventRejectedStep(eventType: string, message: string): TranscriptStep {
  return warningStep("event_rejected", message, { event_type: eventType });
}

export function eventsLostStep(count: number): TranscriptStep {
  return warningStep(
    "events_lost",
    `${count} event(s) of this run could not be recorded: its transcript may be incomplete.`,
    { count },
  );
}

/** `entry` by the size rule of its owner, logged when it was over the limit. */
function fitEntry(entry: TranscriptEntryBody, columns: OwnerColumns): TranscriptEntryBody {
  const fitted = columns.chatSessionId ? fitConversationEntry(entry) : fitTranscriptEntry(entry);
  if (fitted.partBudgetBytes !== undefined) {
    logger.warn("transcript entry over the byte limit: bounded", {
      ...columns,
      kind: entry.kind,
      bytes: fitted.bytes,
      storedBytes: fitted.storedBytes,
      partBudgetBytes: fitted.partBudgetBytes,
    });
  }
  return fitted.entry;
}

/** The columns of an entry's owner. A message's are its run's and its conversation's. */
type OwnerColumns = Pick<
  typeof transcriptEntries.$inferInsert & { turnId: string },
  "runId" | "chatSessionId" | "turnId"
>;

/** Lock the run `owner` names, if any, and say whose its entries are. */
async function lockOwner(
  tx: DbOrTx,
  scope: OrgScope,
  owner: TranscriptOwner,
): Promise<OwnerColumns> {
  if (!("runId" in owner)) return { runId: null, ...owner };
  const { runId } = owner;
  if ("messageSessionId" in owner) {
    return { runId, chatSessionId: owner.messageSessionId, turnId: runId };
  }
  const [run] = await tx
    .select({ messageSessionId: runs.messageSessionId, sinkClosedAt: runs.sinkClosedAt })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, scope.orgId)))
    .for("key share");
  if (owner.whileOpen && run?.sinkClosedAt !== null) throw new RunClosedError(runId);
  return { runId, chatSessionId: run?.messageSessionId ?? null, turnId: runId };
}

/**
 * Order the commits of `owner`'s appends: `transcript_entries.id` is allocated at INSERT, so two
 * writers on one owner could otherwise commit out of id order, and a reader resuming `after` the
 * higher id would skip the lower one for good. The lock is held to the end of the transaction.
 *
 * The owner's row is locked FOR KEY SHARE first, by {@link lockOwner} (what the INSERT's foreign key
 * takes anyway): a transaction holding that row FOR UPDATE (the run finalize) appends under its own
 * lock, so taking the advisory lock before waiting on the row would close a cycle with it. A
 * message's entries are its conversation's too, so its appends are ordered with the conversation's.
 * Run row, conversation row (the subquery below locks first), then advisory lock, and nothing else
 * is taken while this one is held.
 */
function lockAppends(tx: DbOrTx, scope: OrgScope, { chatSessionId, turnId }: OwnerColumns) {
  // A run that is no message has one turn, itself.
  return tx.execute(
    chatSessionId
      ? sql`SELECT ${appendLock(chatSessionId)} FROM (
          SELECT 1 FROM ${chatSessions}
          WHERE ${eq(chatSessions.id, chatSessionId)} AND ${eq(chatSessions.orgId, scope.orgId)}
          FOR KEY SHARE
        ) locked`
      : sql`SELECT ${appendLock(turnId)}`,
  );
}

const appendLock = (owner: string) =>
  sql`pg_advisory_xact_lock(hashtext(${`transcript:${owner}`})::bigint)`;

/**
 * Append `entries` in order; returns their positions, which are committed in order per owner
 * ({@link lockAppends}). A conversation records no system instructions
 * (`@appstrate/core/transcript`): a `system` message there is refused, whole batch.
 */
export async function appendTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptOwner,
  entries: readonly TranscriptEntryBody[],
  executor: DbOrTx = db,
): Promise<number[]> {
  if (entries.length === 0) return [];
  if (
    "chatSessionId" in owner &&
    entries.some((entry) => entry.kind === "message" && entry.role === "system")
  ) {
    throw new Error("A conversation's transcript records no system message");
  }
  const storable = entries.map((entry) => toPgSafe(entry));
  const write = async (tx: DbOrTx): Promise<number[]> => {
    const columns = await lockOwner(tx, scope, owner);
    // Measured before the append lock, which every other writer of the owner waits for.
    const fitted = storable.map((entry) => fitEntry(entry, columns));
    const values = fitted.map((entry) => ({
      orgId: scope.orgId,
      ...columns,
      // A run's system instructions are its own alone: a conversation records none.
      ...(entry.kind === "message" && entry.role === "system" ? { chatSessionId: null } : {}),
      kind: entry.kind,
      entry,
    }));
    // The INSERT takes the positions: it runs once the lock is held.
    const [, rows] = await sendTogether(
      lockAppends(tx, scope, columns),
      tx.insert(transcriptEntries).values(values).returning({ id: transcriptEntries.id }),
    );
    return rows.map((row) => row.id);
  };
  // A caller's transaction keeps the lock to its own end; alone, the append is its own.
  return executor === db ? db.transaction(write) : write(executor);
}

/** Append one entry; returns its position. */
export async function appendTranscriptEntry(
  scope: OrgScope,
  owner: TranscriptOwner,
  entry: TranscriptEntryBody,
  executor: DbOrTx = db,
): Promise<number> {
  const [id] = await appendTranscriptEntries(scope, owner, [entry], executor);
  return id!;
}

/**
 * Best-effort form of {@link appendTranscriptEntry} for a platform step beside the run's work: a
 * failed write is logged, never thrown.
 */
export async function recordRunStep(
  scope: OrgScope,
  runId: string,
  step: TranscriptStep,
): Promise<void> {
  try {
    await appendTranscriptEntry(scope, { runId }, step);
  } catch (err) {
    logger.warn("failed to record a run's transcript step", {
      runId,
      type: step.type,
      error: failureMessage(err),
    });
  }
}

/**
 * The message roles of a run's transcript a reader is not given. Withholding `user` also
 * withholds the run's `compaction` steps, whose summary restates the task.
 */
export type TranscriptWithheld = ReadonlySet<"system" | "user">;

/** What a reader of a conversation's transcript is given: all of it. */
export const NOTHING_WITHHELD: TranscriptWithheld = new Set();

/**
 * What a reader of `runId`'s transcript is not given. A run records two messages that carry the
 * agent's definition:
 * - `system`: the platform's instructions (identity, environment, communication contract,
 *   skills and integrations catalogs, deliverables, output format and schema);
 * - `user` (the task): this run's data (the input with its editor-imposed values, files,
 *   checkpoint, pinned slots, memory, reported history, message), then the agent's `prompt.md`
 *   template, unless the conversation it continues holds it.
 *
 * Both are the agent's content. On a registered agent's run a reader without `agents:read` in the
 * run's space gets neither, not even what `runs.input` and `runs.message` serve them of their own
 * words, and every reader of an inline run gets both, whoever launched it (its package is that
 * launch's own request, as its input is). A `system` agent's run is stricter than `input` and
 * `message`, which an `agents:read` reader still gets: both messages of its transcript are withheld
 * from every reader, `agents:read` included. A run with no row withholds both.
 *
 * A message's `user` entry is what its author wrote, and its author is its only reader: served.
 */
export async function runTranscriptWithheld(
  scope: SpaceScope,
  runId: string,
  permissions: ReadonlySet<string>,
): Promise<TranscriptWithheld> {
  const [row] = await db
    .select({
      source: packages.source,
      ephemeral: packages.ephemeral,
      messageSessionId: runs.messageSessionId,
    })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(runNamed(scope, runId))
    .limit(1);
  if (!row) return new Set(["system", "user"]);
  const served = row.ephemeral === true || readsAgentContent(permissions);
  if (served && row.source !== "system") return NOTHING_WITHHELD;
  return new Set(isChatMessage(row) ? ["system"] : ["system", "user"]);
}

/**
 * The SQL filter dropping the withheld roles' messages; `undefined` when none is. A reader not
 * given the task is not given a `compaction` step either: its `summary` is the model's account of
 * the conversation so far, the task included.
 */
function withheldFilter(withheld: TranscriptWithheld): SQL | undefined {
  if (withheld.size === 0) return undefined;
  const message = and(
    eq(transcriptEntries.kind, "message"),
    inArray(sql`(${transcriptEntries.entry} ->> 'role')`, [...withheld]),
  )!;
  if (!withheld.has("user")) return not(message);
  const compaction = and(
    eq(transcriptEntries.kind, "step"),
    eq(sql`(${transcriptEntries.entry} ->> 'type')`, "compaction"),
  )!;
  return not(or(message, compaction)!);
}

/**
 * The messages holding the tool call `id`, or its response. The entry of a step has no `parts`.
 * One `ANY`, not two tests: each cast parses the whole entry again.
 */
function holdsToolCall(id: string): SQL {
  const holding = (type: "tool_call" | "tool_call_response") =>
    JSON.stringify({ parts: [{ type, id }] });
  return sql`${transcriptEntries.entry}::jsonb @> ANY (ARRAY[${holding("tool_call")}, ${holding("tool_call_response")}]::jsonb[])`;
}

/**
 * The entries of `owner` after position `afterId`, in order, at most `limit`; with `toolCallId`,
 * only those holding that tool call ({@link holdsToolCall}). A conversation that replies to a run
 * opens on {@link repliedExchange}, the instructions left out, and what the person asked in place of
 * each task message, which the platform wrote around it for the model; nothing when they asked nothing.
 * Of a conversation, `afterId` is the last entry its reader holds, and one that is not on the current
 * path is refused (`chat_head_moved`): the rest would not follow what they hold.
 */
export async function listTranscriptEntries(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  page: { afterId?: number | undefined; limit: number; toolCallId?: string | undefined },
  withheld: TranscriptWithheld = NOTHING_WITHHELD,
): Promise<TranscriptEntry[]> {
  // Read with the page, in the one statement.
  const held = "chatSessionId" in owner && page.afterId ? page.afterId : undefined;
  const limit = held === undefined ? page.limit : page.limit + 1;
  const asked = [
    eq(transcriptEntries.orgId, scope.orgId),
    page.afterId === undefined
      ? undefined
      : (held === undefined ? gt : gte)(transcriptEntries.id, page.afterId),
    page.toolCallId === undefined ? undefined : holdsToolCall(page.toolCallId),
  ];
  const select = (question: SQL<RecordedMessage | null>, ...of: (SQL | undefined)[]) =>
    db
      .select({
        id: transcriptEntries.id,
        turnId: transcriptEntries.turnId,
        entry: transcriptEntries.entry,
        question: question.as("question"),
      })
      .from(transcriptEntries)
      .where(and(...asked, ...of))
      .orderBy(transcriptEntries.id)
      .limit(limit);
  if ("runId" in owner) {
    const rows = await select(
      noQuestion,
      eq(transcriptEntries.runId, owner.runId),
      withheldFilter(withheld),
    );
    return rows.map(toEntry);
  }
  // Two reads of an index each, in one statement: an OR of the two would sort the whole
  // conversation for every page.
  const own = select(
    noQuestion,
    eq(transcriptEntries.chatSessionId, owner.chatSessionId),
    entryOnPath(transcriptEntries, pathTo(scope.orgId, headOf(scope.orgId, owner.chatSessionId))),
    withheldFilter(withheld),
  );
  const ofRun = select(
    askedOfRun,
    eq(transcriptEntries.runId, sql`exchange.id`),
    withheldFilter(new Set([...withheld, "system"])),
    or(isNull(roleOf), not(eq(roleOf, "user")), not(isNull(askedOfRun))),
  ).as("of_run");
  // One page per run, by the run's index: under one `ANY`, the planner may walk the whole table in
  // order for the first entries, even for a conversation that replies to nothing.
  const replied = db
    .select({ id: ofRun.id, turnId: ofRun.turnId, entry: ofRun.entry, question: ofRun.question })
    .from(sql`${repliedExchange(scope.orgId, owner.chatSessionId)} exchange`)
    .crossJoinLateral(ofRun)
    .orderBy(ofRun.id)
    .limit(limit);
  const served = unionAll(replied, own).as("page");
  const rows = await db.select().from(served).orderBy(served.id).limit(limit);
  if (held !== undefined && rows.shift()?.id !== held) throw headMoved();
  const spaceOf = await spacesOfFiles(
    scope,
    rows.map((row) => row.question),
  );
  return rows.map((row) => {
    const entry = toEntry(row);
    if (row.question === null || entry.kind !== "message" || entry.role !== "user") return entry;
    const { text, files } = row.question;
    return {
      ...entry,
      parts: [
        ...(text.trim() ? [{ type: "text" as const, content: text }] : []),
        ...files.map((file) => {
          const spaceId = spaceOf.get(file.uri);
          return { type: "file" as const, ...file, ...(spaceId ? { spaceId } : {}) };
        }),
      ],
    };
  });
}

const roleOf = sql<string | null>`(${transcriptEntries.entry} ->> 'role')`;
const noQuestion = sql<RecordedMessage | null>`NULL::jsonb`;
/** The message of the entry's run, when the entry is its task message. */
const askedOfRun = sql<RecordedMessage | null>`CASE WHEN ${roleOf} = 'user' THEN (
  SELECT launched.message FROM ${runs} launched WHERE launched.id = ${transcriptEntries.runId}
) END`;

/** The space of each stored file of `messages`, by the file's address: a reader opens it there. */
async function spacesOfFiles(
  { orgId }: OrgScope,
  messages: readonly (RecordedMessage | null)[],
): Promise<ReadonlyMap<string, string>> {
  const ids = extractFileIds(messages.map((message) => message?.files.map(({ uri }) => uri)));
  if (ids.length === 0) return new Map();
  const stored = await db
    .select({ id: files.id, spaceId: files.spaceId })
    .from(files)
    .where(and(eq(files.orgId, orgId), inArray(files.id, ids)));
  return new Map(stored.map(({ id, spaceId }) => [fileUri(id), spaceId]));
}

/**
 * The run a conversation replies to, which its first message goes on from: none for most. `= ANY` of
 * an array, not `IN` a subquery: the ids are read first, and each run by its key. Joined, the planner
 * may walk every run of the organization for each message.
 */
const repliedRun = (orgId: string, chatSessionId: string): SQL => sql`(
  SELECT replied.id FROM ${runs} replied
  WHERE replied.org_id = ${orgId} AND replied.message_session_id IS NULL AND replied.id = ANY(ARRAY(
    SELECT ${headOf(orgId, chatSessionId)}
    UNION ALL
    SELECT message.previous_run_id FROM ${runs} message
    WHERE message.message_session_id = ${chatSessionId}
  )) LIMIT 1
)`;

/** The run a conversation replies to and every run that one goes on from. */
const repliedExchange = (orgId: string, chatSessionId: string): SQL =>
  pathTo(orgId, repliedRun(orgId, chatSessionId));

/** The run's last assistant message, the tool results after it and the `question_asked` step, in order. */
export async function listLastCalls(
  scope: OrgScope,
  runId: string,
  executor: DbOrTx = db,
): Promise<TranscriptEntry[]> {
  const last = alias(transcriptEntries, "last");
  const lastMessage = db
    .select({ id: last.id })
    .from(last)
    .where(
      and(
        eq(last.runId, runId),
        eq(last.orgId, scope.orgId),
        eq(last.kind, "message"),
        sql`${last.entry} ->> 'role' = 'assistant'`,
      ),
    )
    .orderBy(desc(last.id))
    .limit(1);
  const rows = await executor
    .select({
      id: transcriptEntries.id,
      turnId: transcriptEntries.turnId,
      entry: transcriptEntries.entry,
    })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, scope.orgId),
        eq(transcriptEntries.runId, runId),
        gte(transcriptEntries.id, sql`(${lastMessage})`),
        or(
          eq(transcriptEntries.kind, "message"),
          sql`${transcriptEntries.entry} ->> 'type' = 'question_asked'`,
        ),
      ),
    )
    .orderBy(transcriptEntries.id);
  return rows.map(toEntry);
}

/** Whose entries a conversation is made of: runs by id, or a path of a chat conversation. */
export type ConversationEntriesOf =
  | { runIds: readonly string[] }
  /** With the notices posted on it. `to`: the run the path ends on; the conversation's head without. */
  | { chatSessionId: string; to?: SQL | string };

/**
 * What a model still reads of the runs of `source`, each of which ended before the next one started,
 * in order: of runs, their entries from the first one the newest `compaction` step kept, or all of
 * them without one; a step whose first kept entry is gone is passed over. Of a chat conversation,
 * every entry: what a summary replaced is given back in part (the skills loaded, what the platform
 * told). The system instructions, which each run states anew, are left out. One read, whatever the
 * number of runs. `afterId`: only what was stored since.
 *
 * `complete`: false when they weigh more than `byteLimit`, and only the newest are given.
 */
export async function listConversationEntries(
  scope: OrgScope,
  source: ConversationEntriesOf,
  byteLimit: number,
  afterId = 0,
  executor: DbOrTx = db,
): Promise<{ entries: TranscriptEntry[]; complete: boolean }> {
  const bytes = sql`octet_length(${transcriptEntries.entry}::text)`;
  const read = executor
    .select({
      id: transcriptEntries.id,
      turnId: transcriptEntries.turnId,
      entry: transcriptEntries.entry,
      /** What the entries after this one weigh. */
      newerBytes: sql<number>`coalesce(sum(${bytes}) over (
        order by ${transcriptEntries.id} desc rows between unbounded preceding and 1 preceding
      ), 0)`
        .mapWith(Number)
        .as("newer_bytes"),
      bytes: bytes.mapWith(Number).as("bytes"),
    })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.orgId, scope.orgId),
        "runIds" in source
          ? stillRead(scope, source.runIds)
          : onConversationPath(scope, source.chatSessionId, source.to),
        gt(transcriptEntries.id, afterId),
        withheldFilter(new Set(["system"])),
      ),
    )
    .as("read");
  const rows = await executor
    .select()
    .from(read)
    .where(lte(read.newerBytes, byteLimit))
    .orderBy(read.id);
  const oldest = rows[0];
  return {
    entries: rows.map(toEntry),
    complete: !oldest || oldest.newerBytes + oldest.bytes <= byteLimit,
  };
}

/** The entries of `runIds` from the first one their newest summary kept. */
function stillRead(scope: OrgScope, runIds: readonly string[]): SQL {
  const summary = alias(transcriptEntries, "summary");
  const kept = alias(transcriptEntries, "kept");
  const of = (table: typeof summary | typeof kept) =>
    and(eq(table.orgId, scope.orgId), inArray(table.runId, [...runIds]));
  // A run's own event states it: anything but an id names no entry.
  const keptFrom = sql`${summary.entry} -> 'data' ->> 'kept_from_entry_id'`;
  const keptId = sql`case when ${keptFrom} ~ '^[0-9]{1,18}$' then (${keptFrom})::bigint end`;
  const firstKept = db
    .select({ id: kept.id })
    .from(summary)
    .innerJoin(kept, and(of(kept), eq(kept.id, keptId), lt(kept.id, summary.id)))
    .where(
      and(
        of(summary),
        eq(summary.kind, "step"),
        sql`${summary.entry} ->> 'type' = 'compaction'`,
        sql`${summary.entry} -> 'data' ->> 'summary' <> ''`,
      ),
    )
    .orderBy(desc(summary.id))
    .limit(1);
  return and(
    inArray(transcriptEntries.runId, [...runIds]),
    gte(transcriptEntries.id, sql`coalesce((${firstKept}), 0)`),
  )!;
}

/** A conversation's entries on its path, and those of the runs it replies to: an index each. */
const onConversationPath = (scope: OrgScope, chatSessionId: string, to?: SQL | string): SQL =>
  or(
    and(
      eq(transcriptEntries.chatSessionId, chatSessionId),
      entryOnPath(transcriptEntries, pathTo(scope.orgId, to ?? headOf(scope.orgId, chatSessionId))),
    ),
    onPath(transcriptEntries.runId, repliedExchange(scope.orgId, chatSessionId)),
  )!;

function toEntry(
  row: Pick<typeof transcriptEntries.$inferSelect, "id" | "turnId" | "entry">,
): TranscriptEntry {
  return { ...row.entry, id: String(row.id), turn_id: row.turnId };
}

/** A reader is served at most this of a text the model was given, a step's value, a conversation's tool result. */
const SERVED_PART_BYTE_LIMIT = 64 * 1024;

/**
 * A page of `owner`'s entries as its readers are served them, whichever path they read by: the
 * API's page or the live stream. The store keeps what the model read, whole; a reader is served
 * less, so that a page of hundreds of calls stays light.
 *
 * - What the model wrote, its texts and its reasoning, is served as it is stored: it is the answer,
 *   the live stream has already sent it whole, and the model's own output limit bounds it.
 * - A tool's result is cut inside its texts ({@link boundToolResult}): what is left still reads as
 *   a result, and a thread draws a card from its other fields.
 * - A run's calls are cut at {@link DEFAULT_TOOL_RESULT_BYTE_LIMIT}, their arguments as their
 *   results. The page of one call (`toolCallId`) serves it as it is stored, but only to a reader
 *   from whom nothing is `withheld`: a call can quote the task, which the others are not given.
 */
export async function listServedEntries(
  scope: OrgScope,
  owner: TranscriptReadOwner,
  page: Parameters<typeof listTranscriptEntries>[2],
  withheld: TranscriptWithheld,
): Promise<TranscriptEntry[]> {
  const entries = await listTranscriptEntries(scope, owner, page, withheld);
  const ofRun = "runId" in owner;
  if (ofRun && page.toolCallId !== undefined && withheld.size === 0) return entries;
  const callByteLimit = ofRun ? DEFAULT_TOOL_RESULT_BYTE_LIMIT : SERVED_PART_BYTE_LIMIT;
  return entries.map((entry) => ({
    ...boundTranscriptEntry(
      withBoundedResults(entry, callByteLimit),
      entry.kind === "message" && entry.role === "assistant"
        ? TRANSCRIPT_ENTRY_BYTE_LIMIT
        : SERVED_PART_BYTE_LIMIT,
      callByteLimit,
    ),
    id: entry.id,
    turn_id: entry.turn_id,
  }));
}

function withBoundedResults(entry: TranscriptEntry, limitBytes: number): TranscriptEntry {
  if (entry.kind !== "message" || entry.role !== "tool") return entry;
  const parts = entry.parts.map((part) => ({
    ...part,
    response: boundToolResult(part.response, limitBytes),
  }));
  return { ...entry, parts };
}

/**
 * The `output` the run's last `output` step carries: the payload the agent last meant to deliver
 * (`output` replaces on each call). `null` with no such step, or when the stored value is a
 * truncation marker: a cut payload is not the deliverable.
 */
export async function readLastOutputStep(scope: OrgScope, runId: string): Promise<unknown> {
  const [row] = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runId),
        eq(transcriptEntries.orgId, scope.orgId),
        eq(transcriptEntries.kind, "step"),
        sql`(${transcriptEntries.entry} ->> 'type') = 'output'`,
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(1);
  if (!row || row.entry.kind !== "step") return null;
  const output = row.entry.data.output;
  return output === undefined || isTruncationMarker(output) ? null : output;
}

/** Entries read back, newest first, looking for an assistant message with text (tool calls carry none). */
const LAST_ASSISTANT_TEXT_SCAN = 20;

/**
 * The last text of the run's last turn: what a run that never called `output` last told its
 * reader. What tells it of a child run (its end, an alert) starts a turn, so what the run said
 * before it (that it waits) is no answer. `null` when that turn carries no text.
 */
async function readLastAssistantText(scope: OrgScope, runId: string): Promise<string | null> {
  const rows = await db
    .select({ entry: transcriptEntries.entry })
    .from(transcriptEntries)
    .where(
      and(
        eq(transcriptEntries.runId, runId),
        eq(transcriptEntries.orgId, scope.orgId),
        or(
          and(
            eq(transcriptEntries.kind, "message"),
            sql`(${transcriptEntries.entry} ->> 'role') = 'assistant'`,
          ),
          and(
            eq(transcriptEntries.kind, "step"),
            sql`(${transcriptEntries.entry} ->> 'type') IN ('child_run_ended', 'child_run_alert')`,
          ),
        ),
      ),
    )
    .orderBy(desc(transcriptEntries.id))
    .limit(LAST_ASSISTANT_TEXT_SCAN);
  for (const { entry } of rows) {
    if (entry.kind === "step") return null;
    if (entry.kind !== "message" || entry.role !== "assistant") continue;
    const text = entry.parts
      .flatMap((part) => (part.type === "text" ? [part.content] : []))
      .join("")
      .trim();
    if (text) return text;
  }
  return null;
}

/** What an ended run delivers when it gave no `output`: its last message. `null` when it gave one. */
export async function readFinalMessage(
  scope: OrgScope,
  run: { id: string; result?: unknown },
): Promise<string | null> {
  if (isPlainObject(run.result) && run.result.output !== undefined) return null;
  return readLastAssistantText(scope, run.id);
}
