#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0078 — a chat message is a run (#2863): every stored turn of every conversation becomes one
 * finished run of its author's personal assistant, which is created when they have none. Run after
 * drizzle `0152` and scripts `0074` and `0076`, the platform STOPPED, `pg_dump` first: the former
 * release does not read a converted conversation, so going back means restoring that dump.
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0078-chat-conversations-to-runs.ts [--apply] [--delete-departed]
 *
 * Dry run by default: it reads, writes nothing, takes no lock, and reports what `--apply` would do.
 * A turn shape neither `v1.0.0-beta.77` nor a later release wrote refuses `--apply` before its
 * first write. `--apply` converts each conversation whole in a transaction of its own: cut short,
 * run it again and it goes on with the rest. It ends by comparing every entry and every ledger row
 * with what they were, and by reading each conversation with the code that continues it.
 *
 * In place: an entry gains its run (`run_id`, and `turn_id` that names it) and keeps its position,
 * its date and its bytes. The ledger is not written: the spend stays the conversation's, and a
 * converted message shows none of its own.
 *
 * A conversation whose author has no personal space left in the organization cannot become runs: it
 * is left as it is and reported, or deleted with its files by `--delete-departed`.
 * Detail, durations and way back: scripts/migration/README.md, "`0078`: chat messages as runs".
 */

import { parseArgs } from "node:util";
import { and, DrizzleQueryError, eq, sql, type SQL } from "drizzle-orm";
import type { Db } from "@appstrate/db/client";
import { prefixedId } from "@appstrate/db/ids";
import {
  chatSessions,
  runs,
  type ChatSkillStatusEntry,
  type ChatTurnChoices,
} from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { MODEL_ERROR_CATEGORIES } from "@appstrate/core/model-error";
import { parseScopedName } from "@appstrate/core/naming";
import type { RunStatus } from "@appstrate/core/run-status";
import { TRANSCRIPT_STEP_TYPES } from "@appstrate/core/transcript";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

/** What has to have run before: `0074` stored the turns this one reads, `0076` the spaces. */
const EARLIER = [
  "scripts/migration/0074-unified-transcript.ts",
  "scripts/migration/0076-provision-personal-spaces.ts",
];

/** A chat turn's id, minted by the chat or hashed by `0074`. */
const TURN_ID = /^trn_[0-9a-f]{32}$/;
/** What an entry of a turn is: a message's role, or a step's type. */
const ENTRY_WORDS = new Set<string>(["user", "assistant", "tool", ...TRANSCRIPT_STEP_TYPES]);

/** The status of the run, by the `finish_reason` of the turn's `turn_end`: every one ever stored. */
const STATUS_BY_END: Partial<Record<string, RunStatus>> = {
  stop: "success",
  length: "success",
  content_filter: "success",
  tool_call: "success",
  deadline: "success",
  error: "failed",
  cancelled: "cancelled",
};
const CUT = "The platform stopped before this message ended.";
const MODEL_FAILED = "The model failed to answer this message.";

const SCAN_PAGE = 100;
/** Rows per insert: well under the bind-parameter ceiling, whatever a conversation's length. */
const INSERT_ROWS = 500;
/** Ids listed per kind of anomaly. */
const LISTED = 50;
const PROGRESS_EVERY = 1000;
/** The longest `runs.duration` (`integer`, in ms): 24.8 days. */
const LONGEST = 2 ** 31 - 1;

type Executor = Pick<Db, "execute">;
type ToRows = typeof import("@appstrate/db/client").toRows;

interface Conversation {
  id: string;
  orgId: string;
  userId: string;
  /** The author's personal space, whose assistant ran its messages; `null`: they are gone. */
  spaceId: string | null;
  member: boolean;
  /** The boot waits for it: `false` for an author who left and came back since the conversion. */
  awaited: boolean;
  assistantId: string | null;
  assistantName: string | null;
  /** The turn in flight when the platform stopped. */
  activeTurn: string | null;
  choices: ChatTurnChoices | null;
  skillStatus: Record<string, ChatSkillStatusEntry>;
  /** Set when messages were already converted: the rest of the conversation continues them. */
  headRunId: string | null;
  headConversationId: string | null;
}

interface StoredTurn {
  sessionId: string;
  turnId: string;
  entries: number;
  startedAt: number;
  endedAt: number;
  /** The words of its entries, and the first one's: who or what opened it. */
  words: string[];
  opening: string;
  /** The finish reasons of its `turn_end` steps: `0074` gave one per former message. */
  endReasons: (string | null)[] | null;
  /** The last of those steps. */
  end: {
    finish_reason?: string;
    model_id?: string;
    model_label?: string;
    connection_label?: string;
    error_category?: string;
  } | null;
}

interface PlannedTurn extends StoredTurn {
  status: RunStatus;
  /** The platform stopped before it ended. */
  cut: boolean;
}

interface LaunchedRun {
  id: string;
  /** The turn whose call launched it; `null`: none is known. */
  turnId: string | null;
}

interface Plan {
  turns: PlannedTurn[];
  launched: LaunchedRun[];
  /** What the script does not know how to read. */
  unknown: string[];
}

const among = (column: SQL, ids: readonly string[]): SQL =>
  sql`${column} = ANY(ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`;

/** The reads, on the pool or in the transaction that converts. */
function readers(toRows: ToRows, turnsNotRuns: SQL, conversionAwaited: SQL) {
  /** The conversations left to convert, authors gone included; one alone is locked. */
  async function conversations(
    executor: Executor,
    which: { after: string } | { id: string },
  ): Promise<Conversation[]> {
    return toRows<Conversation>(
      await executor.execute(sql`
        SELECT s.id, s.org_id AS "orgId", s.user_id AS "userId", sp.id AS "spaceId",
          (sp.id IS NOT NULL AND sp.orphaned_at IS NULL) AS member,
          (sp.id IS NOT NULL AND ${conversionAwaited}) AS awaited,
          p.id AS "assistantId", p.draft_manifest ->> 'display_name' AS "assistantName",
          s.active_stream_id AS "activeTurn", s.turn_choices AS choices,
          s.skill_status AS "skillStatus", s.head_run_id AS "headRunId",
          head.conversation_id AS "headConversationId"
        FROM chat_sessions s
        LEFT JOIN spaces sp ON sp.org_id = s.org_id AND sp.owner_user_id = s.user_id
        LEFT JOIN packages p ON p.id = sp.assistant_package_id
        LEFT JOIN runs head ON head.id = s.head_run_id
        WHERE ${"id" in which ? sql`s.id = ${which.id}` : sql`s.id > ${which.after}`}
          AND ${turnsNotRuns}
        ORDER BY s.id LIMIT ${SCAN_PAGE} ${"id" in which ? sql`FOR UPDATE OF s` : sql``}`),
    );
  }

  /** The turns left to convert of `ids`, in the order of their first entries. */
  async function storedTurns(executor: Executor, ids: readonly string[]): Promise<StoredTurn[]> {
    return toRows<StoredTurn>(
      await executor.execute(sql`
        SELECT t.chat_session_id AS "sessionId", t.turn_id AS "turnId", count(*)::int AS entries,
          (extract(epoch FROM min(t.created_at)) * 1000)::float8 AS "startedAt",
          (extract(epoch FROM max(t.created_at)) * 1000)::float8 AS "endedAt",
          jsonb_agg(DISTINCT t.word) AS words,
          (array_agg(t.word ORDER BY t.id))[1] AS opening,
          jsonb_agg(DISTINCT t.closing ->> 'finish_reason')
            FILTER (WHERE t.closing IS NOT NULL) AS "endReasons",
          (array_agg(t.closing ORDER BY t.id DESC) FILTER (WHERE t.closing IS NOT NULL))[1] AS end
        FROM (
          SELECT id, chat_session_id, turn_id, created_at, word,
            CASE WHEN word = 'turn_end' THEN (entry -> 'data')::jsonb END AS closing
          FROM (
            SELECT *, CASE kind WHEN 'message' THEN entry ->> 'role' ELSE entry ->> 'type' END AS word
            FROM transcript_entries
            WHERE ${among(sql`chat_session_id`, ids)} AND run_id IS NULL
              AND starts_with(turn_id, 'trn_')
          ) entries
        ) t
        GROUP BY t.chat_session_id, t.turn_id
        ORDER BY min(t.id)`),
    );
  }

  /** Whether each of `turnIds`, which no `turn_end` closed, still holds a whole answer. */
  async function lastMessages(
    executor: Executor,
    turnIds: readonly string[],
    ids: readonly string[],
  ): Promise<Map<string, { role: string; finishReason: string | null; calls: boolean }>> {
    if (turnIds.length === 0) return new Map();
    const rows = toRows<{
      turnId: string;
      role: string;
      finishReason: string | null;
      calls: boolean;
    }>(
      await executor.execute(sql`
        SELECT DISTINCT ON (turn_id) turn_id AS "turnId", entry ->> 'role' AS role,
          entry ->> 'finish_reason' AS "finishReason",
          (entry -> 'parts')::jsonb @> '[{"type":"tool_call"}]' AS calls
        FROM transcript_entries
        WHERE ${among(sql`chat_session_id`, ids)} AND ${among(sql`turn_id`, turnIds)}
          AND kind = 'message'
        ORDER BY turn_id, id DESC`),
    );
    return new Map(rows.map((row) => [row.turnId, row]));
  }

  /**
   * The runs the conversations launched, each with the turn that did: the one whose `run_launched`
   * step names it, else the one that made its tool call. A model may use a call's id again: the
   * turn that was running as the run started is then the one.
   */
  async function launchedRuns(
    executor: Executor,
    ids: readonly string[],
    turns: readonly StoredTurn[],
  ): Promise<Map<string, LaunchedRun[]>> {
    const rows = toRows<{
      id: string;
      sessionId: string;
      callId: string | null;
      startedAt: number;
      turnId: string | null;
    }>(
      await executor.execute(sql`
        WITH steps AS MATERIALIZED (
          SELECT chat_session_id, turn_id, entry -> 'data' ->> 'runId' AS launched
          FROM transcript_entries
          WHERE ${among(sql`chat_session_id`, ids)} AND kind = 'step'
            AND entry ->> 'type' = 'run_launched'
        )
        SELECT DISTINCT ON (run.id) run.id, run.origin_chat_session_id AS "sessionId",
          run.origin_tool_call_id AS "callId", steps.turn_id AS "turnId",
          (extract(epoch FROM run.started_at) * 1000)::float8 AS "startedAt"
        FROM runs run
        LEFT JOIN steps ON steps.launched = run.id AND steps.chat_session_id = run.origin_chat_session_id
        WHERE ${among(sql`run.origin_chat_session_id`, ids)}
          AND run.origin_run_id IS NULL AND run.root_run_id IS NULL
        ORDER BY run.id`),
    );
    const unnamed = rows.flatMap((row) => (row.turnId === null && row.callId ? [row.callId] : []));
    const calls =
      unnamed.length === 0
        ? []
        : toRows<{ sessionId: string; turnId: string; callId: string }>(
            await executor.execute(sql`
              SELECT DISTINCT t.chat_session_id AS "sessionId", t.turn_id AS "turnId",
                part ->> 'id' AS "callId"
              FROM transcript_entries t, json_array_elements(t.entry -> 'parts') part
              WHERE ${among(sql`t.chat_session_id`, ids)} AND t.kind = 'message'
                AND t.entry ->> 'role' = 'assistant' AND part ->> 'type' = 'tool_call'
                AND ${among(sql`part ->> 'id'`, unnamed)}`),
          );
    const launched = new Map<string, LaunchedRun[]>();
    for (const { id, sessionId, callId, startedAt, turnId } of rows) {
      const calling = calls.filter(
        (call) => call.sessionId === sessionId && call.callId === callId,
      );
      const candidates = turns.filter(
        (turn) =>
          turn.sessionId === sessionId &&
          (turnId === null
            ? calling.some((call) => call.turnId === turn.turnId)
            : turn.turnId === turnId),
      );
      const launcher =
        candidates.find((turn) => turn.startedAt <= startedAt && startedAt <= turn.endedAt) ??
        candidates.at(-1);
      launched.set(sessionId, [
        ...(launched.get(sessionId) ?? []),
        { id, turnId: launcher?.turnId ?? null },
      ]);
    }
    return launched;
  }

  /** What becomes of `some`: the same read for the report and for the write. */
  async function plansOf(
    executor: Executor,
    some: readonly Conversation[],
  ): Promise<Map<string, Plan>> {
    const ids = some.map((conversation) => conversation.id);
    const turns = await storedTurns(executor, ids);
    const open = turns.filter((turn) => turn.end === null).map((turn) => turn.turnId);
    const last = await lastMessages(executor, open, ids);
    const launched = await launchedRuns(executor, ids, turns);
    const activeTurns = new Set(some.map((conversation) => conversation.activeTurn));

    /** Of a turn no `turn_end` closed: stopped mid-way, or whole and its closing step alone lost. */
    const endOfOpen = ({ turnId }: StoredTurn): string | undefined => {
      const message = last.get(turnId);
      if (activeTurns.has(turnId) || message?.role !== "assistant" || message.calls) return;
      return message.finishReason ?? "stop";
    };
    const planned = (turn: StoredTurn): PlannedTurn => {
      const reason = turn.end ? (turn.end.finish_reason ?? "stop") : endOfOpen(turn);
      const status = (reason && STATUS_BY_END[reason]) || "failed";
      // The deadline ends a message on what it wrote, unless its model was failing.
      const failing = reason === "deadline" && turn.end?.error_category !== undefined;
      return { ...turn, status: failing ? "failed" : status, cut: reason === undefined };
    };
    const unknownOf = (turn: StoredTurn): string[] => [
      ...(TURN_ID.test(turn.turnId) ? [] : [`turn id '${turn.turnId}'`]),
      ...turn.words
        .filter((word) => !ENTRY_WORDS.has(word))
        .map((word) => `turn ${turn.turnId}: an entry of kind '${word}'`),
      ...(turn.endReasons ?? [])
        .filter((reason) => reason !== null && !(reason in STATUS_BY_END))
        .map((reason) => `turn ${turn.turnId}: it ended on '${reason}'`),
      ...(["model_id", "model_label", "connection_label"] as const)
        .filter((name) => typeof (turn.end?.[name] ?? "") !== "string")
        .map((name) => `turn ${turn.turnId}: its ${name} is no text`),
    ];
    return new Map(
      ids.map((id) => {
        const own = turns.filter((turn) => turn.sessionId === id);
        return [
          id,
          {
            turns: own.map(planned),
            launched: launched.get(id) ?? [],
            unknown: own.flatMap(unknownOf),
          },
        ];
      }),
    );
  }

  return { conversations, plansOf };
}

/** What went wrong: of a refused query the database's own words, not its thousands of values. */
const reasonOf = (error: unknown): string =>
  getErrorMessage(error instanceof DrizzleQueryError ? (error.cause ?? error) : error);

/** Ids by kind of anomaly, the first {@link LISTED} of each. */
function anomalies() {
  const kinds = new Map<string, { count: number; listed: string[] }>();
  return {
    add(kind: string, id: string) {
      const seen = kinds.get(kind) ?? { count: 0, listed: [] };
      seen.count += 1;
      if (seen.listed.length < LISTED) seen.listed.push(id);
      kinds.set(kind, seen);
    },
    any: () => kinds.size > 0,
    print(out: (line: string) => void) {
      for (const [kind, { count, listed }] of kinds) {
        out(`${kind}: ${count}${count > listed.length ? ` (first ${listed.length})` : ""}`);
        for (const id of listed) out(`  ${id}`);
      }
    },
  };
}

export interface ConversationsToRunsResult {
  /** Conversations converted, or that `--apply` would convert. */
  conversations: number;
  messages: number;
  entries: number;
  assistants: number;
  /** Conversations of authors gone: left, or deleted with `--delete-departed`. */
  departed: number;
}

export async function runConversationsToRuns(options: {
  apply: boolean;
  deleteDeparted?: boolean;
  out: (line: string) => void;
}): Promise<ConversationsToRunsResult> {
  const { apply, deleteDeparted = false, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { CONVERSION_AWAITED, PENDING_DATA_SCRIPTS, TURNS_NOT_RUNS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { ensureAssistant } = await import("../../apps/api/src/services/assistant/assistant.ts");
  const { eraseConversations } = await import("../../apps/api/src/services/assistant/erase.ts");
  const { readConversation } =
    await import("../../apps/api/src/services/chat-messages/conversation.ts");
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const { conversations, plansOf } = readers(toRows, TURNS_NOT_RUNS, CONVERSION_AWAITED);
  const one = async <T extends object>(query: SQL): Promise<T> =>
    toRows<T>(await db.execute(query))[0]!;

  out(await describeDatabaseTarget());
  const { migrated } = await one<{ migrated: boolean }>(
    sql`SELECT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'runs' AND column_name = 'message_session_id') AS migrated`,
  );
  if (!migrated) throw new Error("migration 0152 is not applied: run the migrations first");
  for (const entry of PENDING_DATA_SCRIPTS.filter((entry) => EARLIER.includes(entry.script))) {
    const pending = await entry.pending(db);
    if (pending > 0) throw new Error(`run ${entry.script} first: it has ${pending} rows to fix`);
  }
  const { alive } = await one<{ alive: number }>(sql`SELECT count(*)::int AS alive FROM runs
    WHERE status IN ('pending', 'running') AND last_heartbeat_at > now() - interval '1 minute'`);
  if (alive > 0) {
    out(
      `WARNING: ${alive} run(s) gave a sign of life less than a minute ago. The platform must be ` +
        "stopped: a message it stores meanwhile is only converted by running this script again.",
    );
  }

  /** Every conversation left, in pages, whatever is converted meanwhile. */
  async function eachPage(visit: (page: Conversation[]) => Promise<void>): Promise<void> {
    let after: string | undefined = "";
    while (after !== undefined) {
      const page = await conversations(db, { after });
      if (page.length > 0) await visit(page);
      after = page.at(-1)?.id;
    }
  }

  const result: ConversationsToRunsResult = {
    conversations: 0,
    messages: 0,
    entries: 0,
    assistants: 0,
    departed: 0,
  };
  const found = anomalies();
  const unknown = anomalies();
  const statuses = { success: 0, cancelled: 0, failed: 0 } as Record<RunStatus, number>;
  const authors = new Set<string>();
  const newAssistants = new Set<string>();
  const gone = new Set<string>();
  let launchedRuns = 0;

  for (const { id, turnId } of toRows<{ id: string; turnId: string }>(
    await db.execute(sql`SELECT DISTINCT chat_session_id AS id, turn_id AS "turnId"
      FROM transcript_entries WHERE run_id IS NULL
        AND NOT starts_with(turn_id, 'trn_') AND NOT starts_with(turn_id, 'run_notice_')
      ORDER BY 1, 2`),
  )) {
    unknown.add("not known, nothing can be converted", `${id}: turn id '${turnId}'`);
  }
  await eachPage(async (page) => {
    const plans = await plansOf(db, page);
    for (const { id, orgId, userId, spaceId, member, awaited, assistantId } of page) {
      const plan = plans.get(id)!;
      const author = `${orgId} ${userId}`;
      for (const what of plan.unknown) {
        unknown.add("not known, nothing can be converted", `${id}: ${what}`);
      }
      if (spaceId === null) {
        result.departed += 1;
        gone.add(author);
        found.add(
          "conversations whose author has no personal space left in the organization, " +
            (deleteDeparted ? "deleted with their files by --delete-departed" : "left unread"),
          `${id} (organization ${orgId}, user ${userId})`,
        );
        continue;
      }
      result.conversations += 1;
      authors.add(author);
      if (assistantId === null && member) newAssistants.add(author);
      if (!member) {
        found.add("conversations of an author who left, their space not emptied yet", id);
      }
      if (!awaited) {
        found.add(
          "conversations of an author back since the conversion, which no boot waits for",
          id,
        );
      }
      launchedRuns += plan.launched.length;
      for (const launched of plan.launched) {
        if (launched.turnId !== null) continue;
        found.add(
          "launched runs whose message is not known: they stay the conversation's, tied to no message",
          `${launched.id} (conversation ${id})`,
        );
      }
      for (const turn of plan.turns) {
        result.messages += 1;
        result.entries += turn.entries;
        statuses[turn.status] += 1;
        if (turn.cut)
          found.add("messages the platform cut, failed runs from now on", `${id} ${turn.turnId}`);
        if (turn.endedAt - turn.startedAt > LONGEST) {
          found.add(
            "messages that lasted longer than a run can tell (24.8 days), given that duration",
            `${id} ${turn.turnId}`,
          );
        }
        if (turn.opening === "assistant") {
          found.add("answers with no message before them, converted alone", `${id} ${turn.turnId}`);
        }
      }
    }
  });
  result.assistants = newAssistants.size;

  table(
    ["", "count"],
    [
      ["conversations to convert", String(result.conversations)],
      ["  their authors", String(authors.size)],
      ["  assistants to create", String(result.assistants)],
      ["messages (one run each)", String(result.messages)],
      ["  answered", String(statuses.success)],
      ["  stopped by their author", String(statuses.cancelled)],
      ["  failed", String(statuses.failed)],
      ["entries", String(result.entries)],
      ["runs they launched", String(launchedRuns)],
      ["conversations of authors gone", String(result.departed)],
      ["  their authors", String(gone.size)],
    ],
  ).forEach(out);
  found.print(out);
  unknown.print(out);
  if (unknown.any()) {
    throw new Error(
      "the turns listed as not known were written by no release this script reads: nothing was written",
    );
  }
  if (!apply) {
    out("0078: DRY RUN — nothing written. Stop the platform, take a dump, re-run with --apply.");
    return result;
  }

  if (deleteDeparted) {
    let deleted = 0;
    await eachPage(async (page) => {
      for (const { id, spaceId } of page) {
        if (spaceId !== null) continue;
        deleted += await db.transaction((tx) => eraseConversations(tx, eq(chatSessions.id, id)));
      }
    });
    out(`conversations of authors gone deleted: ${deleted}; their files go once the platform runs`);
  }

  /** Of every row there is now, its count and a sum over its bytes: to find again at the end. */
  const { lastEntry, lastSpend } = await one<{ lastEntry: string; lastSpend: string }>(
    sql`SELECT (SELECT COALESCE(max(id), 0) FROM transcript_entries)::text AS "lastEntry",
      (SELECT COALESCE(max(id), 0) FROM llm_usage)::text AS "lastSpend"`,
  );
  const fingerprint = () =>
    one<{ entries: number; spend: number }>(sql`SELECT * FROM
      (SELECT count(*)::int AS entries, sum(hashtextextended(
          concat_ws('|', id, org_id, chat_session_id, kind, created_at, entry::text), 0))::text AS "entryBytes"
        FROM transcript_entries
        WHERE chat_session_id IS NOT NULL AND id <= ${lastEntry}::bigint) t,
      (SELECT count(*)::int AS spend, sum(hashtextextended(u::text, 0))::text AS "spendBytes"
        FROM llm_usage u
        WHERE chat_session_id IS NOT NULL AND id <= ${lastSpend}::bigint) u`);
  const before = await fingerprint();

  async function convert(tx: Tx, id: string): Promise<boolean> {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
    const [conversation] = await conversations(tx, { id });
    if (!conversation || conversation.spaceId === null) return false;
    const { orgId, userId, spaceId, assistantId, choices } = conversation;
    const plan = (await plansOf(tx, [conversation])).get(id)!;
    if (plan.unknown.length > 0) throw new Error(plan.unknown.join("; "));

    const runIds = new Map(plan.turns.map((turn) => [turn.turnId, prefixedId("run")]));
    const last = plan.turns.at(-1);
    const pins = conversation.skillStatus;
    const messageChoices = {
      ...(choices?.locale !== undefined && { locale: choices.locale }),
      ...(choices?.inlineRunsUseChatModel !== undefined && {
        inlineRunsUseChatModel: choices.inlineRunsUseChatModel,
      }),
      ...(choices?.contextAllSpaces !== undefined && {
        contextAllSpaces: choices.contextAllSpaces,
      }),
      ...(Object.keys(pins).length > 0 && { pins }),
    };
    let previousRunId = conversation.headRunId;
    let conversationId = previousRunId && (conversation.headConversationId ?? previousRunId);
    const values = plan.turns.map((turn): typeof runs.$inferInsert => {
      const runId = runIds.get(turn.turnId)!;
      const startedAt = new Date(turn.startedAt);
      const completedAt = new Date(turn.endedAt);
      const { end } = turn;
      const category = MODEL_ERROR_CATEGORIES.find((known) => known === end?.error_category);
      const row = {
        id: runId,
        orgId,
        spaceId,
        userId,
        packageId: assistantId,
        agentScope: assistantId && (parseScopedName(assistantId)?.scope ?? null),
        agentName: conversation.assistantName,
        ofAssistant: true,
        messageSessionId: id,
        previousRunId,
        conversationId,
        status: turn.status,
        startedAt,
        completedAt,
        duration: Math.min(completedAt.getTime() - startedAt.getTime(), LONGEST),
        lastHeartbeatAt: completedAt,
        sinkClosedAt: completedAt,
        modelId: end?.model_id ?? null,
        modelLabel: end?.model_label ?? null,
        modelConnectionLabel: end?.connection_label ?? null,
        ...(turn.status === "failed" && {
          error: turn.cut ? CUT : MODEL_FAILED,
          modelErrorCategory: category ?? null,
        }),
        // Read off the last message: what one the platform opens goes on with, the role preview
        // included, and what became of each pinned skill.
        ...(turn === last && {
          messageChoices,
          ...(choices?.viewAs !== undefined && {
            platformCeiling: {
              permissions: null,
              spaceIds: null,
              chatSessionId: id,
              viewAs: choices.viewAs,
            },
          }),
        }),
      };
      previousRunId = runId;
      conversationId ??= runId;
      return row;
    });
    for (let at = 0; at < values.length; at += INSERT_ROWS) {
      await tx.insert(runs).values(values.slice(at, at + INSERT_ROWS));
    }

    const [moved] = toRows<{ entries: number }>(
      // Looked up, not joined: once the statistics tell that few entries have no run left, a join
      // compares each entry with each message.
      await tx.execute(sql`WITH moved AS (
        UPDATE transcript_entries t
        SET run_id = messages.runs ->> t.turn_id, turn_id = messages.runs ->> t.turn_id
        FROM (SELECT ${JSON.stringify(Object.fromEntries(runIds))}::jsonb AS runs) messages
        WHERE t.chat_session_id = ${id} AND t.run_id IS NULL AND messages.runs ? t.turn_id
        RETURNING 1
      ) SELECT count(*)::int AS entries FROM moved`),
    );
    const planned = plan.turns.reduce((sum, turn) => sum + turn.entries, 0);
    if (moved!.entries !== planned) {
      throw new Error(`${moved!.entries} entries given a run, ${planned} read before`);
    }

    const origins = plan.launched.flatMap((launched) =>
      launched.turnId === null ? [] : [{ id: launched.id, origin: runIds.get(launched.turnId)! }],
    );
    if (origins.length > 0) {
      await tx.execute(sql`UPDATE runs SET origin_run_id = launched.origin
        FROM jsonb_to_recordset(${JSON.stringify(origins)}::jsonb) AS launched(id text, origin text)
        WHERE runs.id = launched.id`);
    }
    // What the picker opens on today: the model of the newest turn that names one.
    const lastModel = plan.turns.findLast((turn) => turn.end?.model_id)?.end?.model_id;
    await tx
      .update(chatSessions)
      .set({
        headRunId: previousRunId,
        modelId: sql`COALESCE(${chatSessions.modelId}, ${choices?.modelId ?? lastModel ?? null}::text)`,
        ...(choices?.generation && {
          generation: sql`COALESCE(${chatSessions.generation}, ${JSON.stringify(choices.generation)}::jsonb)`,
        }),
      })
      .where(eq(chatSessions.id, id));
    return true;
  }

  const startedAt = Date.now();
  const seconds = () => `${Math.round((Date.now() - startedAt) / 1000)} s`;
  let done = 0;
  await eachPage(async (page) => {
    for (const { id, orgId, userId, spaceId } of page) {
      if (spaceId === null) continue;
      try {
        // Idempotent, nothing for an author who left, and a transaction of its own: a new assistant
        // stays its author's whatever becomes of this conversation.
        await ensureAssistant(orgId, userId);
        if (await db.transaction((tx) => convert(tx, id))) done += 1;
      } catch (error) {
        throw new Error(
          `conversation ${id} could not be converted: ${reasonOf(error)}. It is as it was, and ` +
            `the ${done} converted before it are whole: fix the cause and run the script again`,
          { cause: error },
        );
      }
      if (done > 0 && done % PROGRESS_EVERY === 0) {
        out(`  ${done} of ${result.conversations} conversations converted, ${seconds()}`);
      }
    }
  });
  out(`converted: ${done} conversations in ${seconds()}`);

  const after = await fingerprint();
  if (!Bun.deepEquals(after, before)) {
    throw new Error(
      `an entry or a ledger row of a conversation is not what it was (before ${JSON.stringify(before)}, ` +
        `after ${JSON.stringify(after)}): do not start the platform, restore the dump`,
    );
  }
  out(
    `compared, unchanged: ${after.entries} entries and ${after.spend} ledger rows of conversations`,
  );
  const { left } = await one<{ left: number }>(
    sql`SELECT count(*)::int AS left FROM chat_sessions s
      JOIN spaces sp ON sp.org_id = s.org_id AND sp.owner_user_id = s.user_id
      WHERE ${TURNS_NOT_RUNS}`,
  );
  if (left > 0) {
    throw new Error(
      `${left} conversation(s) got a message while the script ran: stop the platform, run it again`,
    );
  }

  // Read by the function the next message reads its history with: every entry has to be in it.
  const unreadable = anomalies();
  let read = 0;
  let failed = 0;
  for (let from = ""; ;) {
    const heads = await db
      .select({
        id: chatSessions.id,
        orgId: chatSessions.orgId,
        stored: sql<string[]>`ARRAY(SELECT t.id::text FROM transcript_entries t
          WHERE t.chat_session_id = ${chatSessions.id})`,
      })
      .from(chatSessions)
      .innerJoin(
        runs,
        and(eq(runs.id, chatSessions.headRunId), eq(runs.messageSessionId, chatSessions.id)),
      )
      .where(sql`${chatSessions.id} > ${from}`)
      .orderBy(chatSessions.id)
      .limit(SCAN_PAGE);
    for (const { id, orgId, stored } of heads) {
      try {
        const { entries, complete } = await readConversation({ orgId, sessionId: id });
        const given = new Set(entries.map((entry) => entry.id));
        const missing = stored.filter((entryId) => !given.has(entryId)).length;
        if (complete && missing > 0) {
          throw new Error(
            `its next message would not read ${missing} of its ${stored.length} entries`,
          );
        }
        read += 1;
      } catch (error) {
        failed += 1;
        unreadable.add("not read whole", `${id}: ${getErrorMessage(error)}`);
      }
    }
    const last = heads.at(-1);
    if (!last) break;
    from = last.id;
  }
  out(`read by the code that continues them: ${read} conversations, ${seconds()} in all`);
  unreadable.print(out);
  if (failed > 0) {
    throw new Error(
      `every conversation is converted, but the next message of the ${failed} listed above would not ` +
        "start from their whole history, for the reason given. Running the script again changes " +
        "nothing: do not start the platform, restore the dump",
    );
  }
  out("0078: APPLIED — committed.");
  return { ...result, conversations: done };
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" }, "delete-departed": { type: "boolean" } },
      strict: true,
    });
    const apply = values.apply === true;
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0078 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runConversationsToRuns({
      apply,
      deleteDeparted: values["delete-departed"] === true,
      out,
    });
    code = 0;
  } catch (error) {
    process.stdout.write(`0078: FAILED — ${reasonOf(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
