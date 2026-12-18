#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0074 — one transcript (#2715): every conversation stored as `chat_messages` is converted to the
 * transcript entries the chat writes now, its read watermarks rewritten to entry ids, and every
 * `run_logs` row is deleted. Run after drizzle `0136`, before the release first serves (`pg_dump`
 * first): the `0074` entry of `PENDING_DATA_SCRIPTS` refuses the boot until then. The mapping,
 * what is unconvertible, and rollback: scripts/migration/README.md, "Detail — one transcript".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts \
 *     [--apply] [--batch-size <conversations, 100>] [--run-logs-batch-size <rows, 10000>]
 *
 * Dry run by default (converts and validates, writes nothing). `--apply` commits per batch, each
 * conversation whole, and exits 1 unless the boot guard's count is then 0. Targets `DATABASE_URL`
 * or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { chatMessages, chatSessions, runs, type ChatMessageContent } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { AGENT_PROMPT_PART_TYPE, agentPromptDataSchema } from "@appstrate/core/chat-message";
import {
  appstrateResumeSchema,
  readAppstrateToolPartMetadata,
} from "@appstrate/core/chat-turn-metadata";
import {
  boundTranscriptEntry,
  TRANSCRIPT_PART_BYTE_LIMIT,
  transcriptEntryBodySchema,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";
import { rewriteFileReads } from "./0055-chat-file-read-receipts.ts";
import { rewriteToolPartStamps } from "./0061-chat-tool-part-stamps.ts";
import { rewriteChatContent } from "./0067-chat-resume-metadata.ts";
import { rewriteRunNotice } from "./0072-chat-run-notice-links.ts";

const SCRIPT = "scripts/migration/0074-unified-transcript.ts";

/** `runNoticeTurnId`'s prefix (`packages/module-chat/src/persistence.ts`), the old message id's too. */
const NOTICE_PREFIX = "run_notice_";

type Json = Record<string, unknown>;
type MessageEntry = Extract<TranscriptEntryBody, { kind: "message" }>;
type UserPart = Extract<MessageEntry, { role: "user" }>["parts"][number];
type AssistantPart = Extract<MessageEntry, { role: "assistant" }>["parts"][number];
type ToolResponsePart = Extract<MessageEntry, { role: "tool" }>["parts"][number];

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);

export interface StoredChatMessage {
  seq: number;
  messageId: string;
  content: ChatMessageContent;
}

export interface PlannedEntry {
  turnId: string;
  entry: TranscriptEntryBody;
  /** A `compaction` step: the index, among the planned entries, of the entry its history keeps from. */
  keptFrom?: number;
}

export interface ConversationProblem {
  seq: number;
  reason: string;
}

export type ConvertedConversation =
  | {
      ok: true;
      entries: PlannedEntry[];
      /** Per message, index for index: the last planned entry up to and including it, or -1. */
      lastEntryUpTo: number[];
      emptyMessages: number;
      droppedSummaries: ConversationProblem[];
    }
  | { ok: false; problems: ConversationProblem[] };

/** A turn id the chat's rule allows (`trn_` + 32 hex), the same on every run of the script. */
function turnIdOf(sessionId: string, messageId: string): string {
  const hex = new Bun.CryptoHasher("sha256").update(`${sessionId}\u0000${messageId}`).digest("hex");
  return `trn_${hex.slice(0, 32)}`;
}

/** The row as the pending display scripts would have left it. */
export function currentContent(
  message: StoredChatMessage,
  notice: { orgId: string; runSpaceId: string } | undefined,
): ChatMessageContent {
  let content = rewriteChatContent(message.content);
  if (Array.isArray(content.parts)) {
    const reads = rewriteFileReads(content.parts).parts;
    content = { ...content, parts: rewriteToolPartStamps(reads).parts };
  }
  if (notice && message.messageId.startsWith(NOTICE_PREFIX)) {
    content = rewriteRunNotice(content, message.messageId.slice(NOTICE_PREFIX.length), notice);
  }
  return content;
}

class Unconvertible extends Error {}

function fail(reason: string): never {
  throw new Unconvertible(reason);
}

/** The AI SDK's finish reasons in the transcript's words; `other` and `unknown` said `stop`. */
const FINISH_REASONS: Readonly<Record<string, string>> = {
  stop: "stop",
  length: "length",
  "content-filter": "content_filter",
  "tool-calls": "tool_call",
  error: "error",
  deadline: "deadline",
  other: "stop",
  unknown: "stop",
};

/** A `data-*` part neither the old replay nor the UI read (`data-space-choice`, #2397). */
const isInertDataPart = (part: Json): boolean =>
  typeof part.type === "string" && part.type.startsWith("data-");

const unknownPart = (role: string, part: Json, index: number): never =>
  fail(`${role} part ${index} has the unknown type ${JSON.stringify(part.type)}`);

// A part's types (text, URI, media type, call id and name) are the stored schema's to check.
function userParts(content: ChatMessageContent): UserPart[] {
  const parts: UserPart[] = [];
  const resume = field(field(content.metadata, "appstrate"), "resume");
  if (isObject(resume)) {
    const kept = (["packageId", "name", "icon"] as const).flatMap((key) => {
      const parsed = appstrateResumeSchema.shape[key].safeParse(resume[key]);
      return parsed.success && parsed.data !== undefined ? [[key, parsed.data]] : [];
    });
    parts.push({ type: "integration_resumed", ...Object.fromEntries(kept) });
  }
  const typed = content.parts
    .map((part) => (field(part, "type") === "text" ? field(part, "text") : undefined))
    .filter((text): text is string => typeof text === "string" && text.length > 0)
    .join("\n\n");
  content.parts.forEach((part, index) => {
    if (!isObject(part)) fail(`part ${index} is not an object`);
    if (part.type === "text") {
      if (part.text !== "") parts.push({ type: "text", content: part.text as string });
    } else if (part.type === "file") {
      const meta = field(part.providerMetadata, "appstrate");
      const size = field(meta, "size");
      const spaceId = field(meta, "spaceId");
      parts.push({
        type: "file",
        uri: part.url as string,
        mime_type: part.mediaType as string,
        ...(typeof part.filename === "string" && part.filename ? { name: part.filename } : {}),
        ...(Number.isInteger(size) && (size as number) >= 0 ? { size: size as number } : {}),
        ...(typeof spaceId === "string" && spaceId ? { spaceId } : {}),
      });
    } else if (part.type === AGENT_PROMPT_PART_TYPE) {
      const data = agentPromptDataSchema.safeParse(part.data);
      if (!data.success) fail(`agent launch part ${index} is malformed`);
      const { name, title, text } = data.data;
      parts.push({ type: "agent_launch", name, title, instructions: text ?? typed });
    } else if (!isInertDataPart(part)) {
      unknownPart("user", part, index);
    }
  });
  return parts;
}

/** A settled call's response part; `undefined` while the call had none (the turn died). */
function toolResponseOf(part: Json, id: string): ToolResponsePart | undefined {
  const reason = field(part.approval, "reason");
  const outcome =
    part.state === "output-available"
      ? { response: part.output ?? null, is_error: false }
      : part.state === "output-error"
        ? { response: typeof part.errorText === "string" ? part.errorText : "", is_error: true }
        : part.state === "output-denied"
          ? {
              response: typeof reason === "string" ? reason : "Tool execution was denied.",
              is_error: true,
            }
          : undefined;
  if (!outcome) return undefined;
  const meta = readAppstrateToolPartMetadata(part.resultProviderMetadata);
  const duration = meta?.durationMs;
  const acted = meta?.actedSpaceIds?.filter((spaceId) => spaceId.length > 0);
  return {
    type: "tool_call_response",
    id,
    ...outcome,
    ...(duration !== undefined && Number.isFinite(duration) && duration >= 0
      ? { duration_ms: Math.round(duration) }
      : {}),
    ...(acted?.length ? { acted_space_ids: acted } : {}),
    ...(meta?.presentation ? { presentation: meta.presentation } : {}),
  };
}

/**
 * One assistant entry per step (`step-start`), then a tool entry per settled call. `projected`:
 * the old projection's Pi messages (`structured-session.ts` before #2715), offset for offset, as
 * indices in `entries`: what a summary's `keptFrom.offset` ranks in. It replayed no reasoning.
 */
function assistantEntries(content: ChatMessageContent) {
  const entries: MessageEntry[] = [];
  const projected: number[] = [];
  let segment: { part: Json; index: number }[] = [];
  const flush = () => {
    const parts: AssistantPart[] = [];
    const responses: ToolResponsePart[] = [];
    let replayed = false;
    for (const { part, index } of segment) {
      if (part.type === "text" || part.type === "reasoning") {
        if (part.text === "") continue;
        parts.push({ type: part.type, content: part.text as string });
        replayed ||= part.type === "text";
        continue;
      }
      if (isInertDataPart(part)) continue;
      const name =
        part.type === "dynamic-tool"
          ? part.toolName
          : typeof part.type === "string" && part.type.startsWith("tool-")
            ? part.type.slice(5)
            : unknownPart("assistant", part, index);
      const id = part.toolCallId as string;
      const lookup = readAppstrateToolPartMetadata(part.callProviderMetadata)?.lookup;
      parts.push({
        type: "tool_call",
        id,
        name: name as string,
        arguments: part.input ?? {},
        ...(lookup ? { lookup } : {}),
      });
      replayed = true;
      const response = toolResponseOf(part, id);
      if (response) responses.push(response);
    }
    segment = [];
    if (parts.length === 0) return;
    if (replayed) projected.push(entries.length);
    const finish = parts.some((part) => part.type === "tool_call") ? "tool_call" : "stop";
    entries.push({ kind: "message", role: "assistant", parts, finish_reason: finish });
    for (const response of responses) {
      projected.push(entries.length);
      entries.push({ kind: "message", role: "tool", parts: [response] });
    }
  };
  content.parts.forEach((part, index) => {
    if (!isObject(part)) fail(`part ${index} is not an object`);
    if (part.type === "step-start") flush();
    else segment.push({ part, index });
  });
  flush();
  return { entries, projected };
}

/** The `turn_end` step's data (`pi-chat/engine.ts`) from the old `metadata.appstrate.turn`. */
function turnEndData(turn: Json): Json {
  const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const bool = (value: unknown) => (typeof value === "boolean" ? value : undefined);
  const context = isObject(turn.context) ? turn.context : {};
  const measured = [context.tokens, context.window, context.compactAt].every(
    (value) => num(value) !== undefined,
  );
  const data: Json = {
    finish_reason: FINISH_REASONS[str(turn.finishReason) ?? ""] ?? "stop",
    model_id: str(turn.modelId),
    model_label: str(turn.modelLabel),
    connection_label: str(turn.connectionLabel),
    step_count: num(turn.stepCount),
    tool_step_budget: num(turn.toolStepBudget) ?? num(turn.maxSteps),
    tool_step_budget_reached: bool(turn.maxStepsReached),
    error_category: str(turn.errorCategory),
    error_retryable: bool(turn.errorRetryable),
    error_reason: str(turn.errorReason),
    request_id: str(turn.requestId),
    context: measured
      ? {
          tokens: context.tokens,
          window: context.window,
          compact_at: context.compactAt,
          ...(context.windowAssumed === true ? { window_assumed: true } : {}),
        }
      : undefined,
  };
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

/**
 * One conversation's rows (`seq` order, display rewrites applied) as the entries the chat writes
 * now. Pure: a conversation is converted whole, or not at all.
 */
export function convertConversation(
  sessionId: string,
  messages: readonly StoredChatMessage[],
): ConvertedConversation {
  const entries: PlannedEntry[] = [];
  const lastEntryUpTo: number[] = [];
  /** Per message: its first planned entry, and its old projection's offsets as planned entries. */
  const anchors: { first: number; projected: number[] }[] = [];
  const droppedSummaries: ConversationProblem[] = [];
  const problems: ConversationProblem[] = [];
  let emptyMessages = 0;
  let openTurn: string | undefined;

  const plan = (turnId: string, entry: TranscriptEntryBody, keptFrom?: number) =>
    entries.push({ turnId, entry, ...(keptFrom !== undefined ? { keptFrom } : {}) });

  /** The entry a summary's kept history starts at, or why the old `resolveSummaryCheckpoint` ignored it. */
  const summaryAnchor = (summary: unknown, carrier: number) => {
    const { text, tokensBefore, keptFrom }: Json = isObject(summary) ? summary : {};
    const offset = field(keptFrom, "offset") as number;
    if (
      typeof text !== "string" ||
      !text ||
      typeof field(keptFrom, "messageId") !== "string" ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      typeof tokensBefore !== "number" ||
      tokensBefore < 0
    ) {
      return "malformed summary";
    }
    let at = carrier;
    while (at >= 0 && messages[at]!.messageId !== field(keptFrom, "messageId")) at -= 1;
    if (at < 0) return "its kept history is not before it";
    const { first, projected } = anchors[at]!;
    if (offset < projected.length) {
      const entry = projected[offset]!;
      const on = entries[entry]!.entry;
      if (on.kind === "message" && on.role === "tool") return "its anchor lands on a tool result";
      return { text, tokensBefore, entry };
    }
    // The old reader accepted offset 0 of a message it projected to nothing: what follows its start.
    if (offset > 0) return "its anchor offset is past the message's projection";
    if (first >= entries.length) return "its kept history is empty";
    return { text, tokensBefore, entry: first };
  };

  messages.forEach((message, index) => {
    const anchor = { first: entries.length, projected: [] as number[] };
    anchors.push(anchor);
    try {
      const { content, messageId } = message;
      if (!Array.isArray(content.parts)) fail("its parts are not a list");
      if (content.role === "user") {
        openTurn = turnIdOf(sessionId, messageId);
        const parts = userParts(content);
        if (parts.length > 0) {
          anchor.projected = [entries.length];
          plan(openTurn, { kind: "message", role: "user", parts });
        }
      } else if (content.role === "assistant") {
        const notice = messageId.startsWith(NOTICE_PREFIX);
        const turnId = notice ? messageId : (openTurn ??= turnIdOf(sessionId, messageId));
        const projection = assistantEntries(content);
        anchor.projected = projection.projected.map((offset) => anchor.first + offset);
        for (const entry of projection.entries) plan(turnId, entry);
        const turn = notice ? undefined : field(field(content.metadata, "appstrate"), "turn");
        if (isObject(turn)) {
          if (turn.summary !== undefined) {
            const anchored = summaryAnchor(turn.summary, index);
            if (typeof anchored === "string") {
              droppedSummaries.push({ seq: message.seq, reason: anchored });
            } else {
              const data = {
                summary: anchored.text,
                tokens_before: anchored.tokensBefore,
                kept_from_entry_id: "",
              };
              plan(turnId, transcriptStep("compaction", "info", data), anchored.entry);
            }
          }
          plan(turnId, transcriptStep("turn_end", "info", turnEndData(turn)));
        }
      } else {
        fail(`its role is ${JSON.stringify(content.role)}`);
      }
      if (entries.length === anchor.first) emptyMessages += 1;
    } catch (error) {
      if (!(error instanceof Unconvertible)) throw error;
      problems.push({ seq: message.seq, reason: error.message });
    }
    lastEntryUpTo.push(entries.length - 1);
  });

  if (problems.length === 0 && entries.length === 0) {
    problems.push({ seq: messages[0]?.seq ?? 0, reason: "it yields no entry" });
  }
  if (problems.length > 0) return { ok: false, problems };
  entries.forEach((planned, index) => {
    const parsed = transcriptEntryBodySchema.safeParse(planned.entry);
    if (parsed.success) {
      planned.entry = boundTranscriptEntry(parsed.data, TRANSCRIPT_PART_BYTE_LIMIT);
      return;
    }
    const seq = messages[lastEntryUpTo.findIndex((last) => last >= index)]?.seq ?? 0;
    const path = parsed.error.issues[0]?.path.join(".") ?? "";
    problems.push({ seq, reason: `entry ${index} is not a stored entry (${path})` });
  });
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, entries, lastEntryUpTo, emptyMessages, droppedSummaries };
}

class DryRunRollback extends Error {}

export interface UnifiedTranscriptResult {
  conversations: number;
  entries: number;
  emptyMessages: number;
  droppedSummaries: number;
  unconvertible: { sessionId: string; problems: ConversationProblem[] }[];
  runLogs: number;
}

/** A conversation to convert; `answer` and `read` are still `chat_messages.seq` values. */
interface SessionRow {
  id: string;
  orgId: string;
  answer: number | null;
  read: number | null;
}

/** Rows per insert: well under the bind-parameter ceiling, whatever a conversation's length. */
const INSERT_ROWS = 500;

export async function runUnifiedTranscript(options: {
  apply: boolean;
  out: (line: string) => void;
  batchSize?: number;
  runLogsBatchSize?: number;
}): Promise<UnifiedTranscriptResult> {
  const { apply, out, batchSize = 100, runLogsBatchSize = 10_000 } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { appendTranscriptEntries } =
    await import("../../apps/api/src/services/state/transcript.ts");
  // The boot guard's own predicate: what it counts is exactly what this script converts.
  const { PENDING_DATA_SCRIPTS, UNIFIED_TRANSCRIPT } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  out(await describeDatabaseTarget());

  const result: UnifiedTranscriptResult = {
    conversations: 0,
    entries: 0,
    emptyMessages: 0,
    droppedSummaries: 0,
    unconvertible: [],
    runLogs: 0,
  };
  const timeouts = async (tx: Tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
  };

  async function writeConversation(
    tx: Tx,
    session: SessionRow,
    messages: StoredChatMessage[],
    converted: Extract<ConvertedConversation, { ok: true }>,
  ): Promise<void> {
    const ids: number[] = [];
    let group: PlannedEntry[] = [];
    const flush = async () => {
      if (group.length === 0) return;
      const owner = { chatSessionId: session.id, turnId: group[0]!.turnId };
      const entries = group.map((planned) => planned.entry);
      ids.push(...(await appendTranscriptEntries({ orgId: session.orgId }, owner, entries, tx)));
      group = [];
    };
    for (const planned of converted.entries) {
      // A compaction names an entry before it by id: everything before it is written first.
      if (planned.keptFrom !== undefined) {
        await flush();
        const step = planned.entry as Extract<TranscriptEntryBody, { kind: "step" }>;
        step.data = { ...step.data, kept_from_entry_id: String(ids[planned.keptFrom]) };
      }
      if (group.length >= INSERT_ROWS || (group[0] && group[0].turnId !== planned.turnId)) {
        await flush();
      }
      group.push(planned);
    }
    await flush();

    /** The id of the last entry up to the message a watermark `seq` named (`null`: none). */
    const pointer = (seq: number | null): number | null => {
      if (seq === null) return null;
      const at = messages.findLastIndex((message) => message.seq <= seq);
      const last = at < 0 ? -1 : converted.lastEntryUpTo[at]!;
      return last < 0 ? null : ids[last]!;
    };
    // `lastEntryUpTo` never decreases, so a read watermark at or past the answer stays so.
    await tx.execute(sql`UPDATE chat_sessions
      SET last_answer_entry_id = ${pointer(session.answer)},
          last_read_entry_id = ${pointer(session.read)}
      WHERE id = ${session.id}`);
    result.conversations += 1;
    result.entries += ids.length;
    result.emptyMessages += converted.emptyMessages;
    result.droppedSummaries += converted.droppedSummaries.length;
    for (const dropped of converted.droppedSummaries) {
      out(`  ${session.id} seq ${dropped.seq}: summary dropped (${dropped.reason})`);
    }
  }

  /** One batch of conversations after `after`, in its own transaction; returns the last id seen. */
  async function convertBatch(after: string): Promise<string | undefined> {
    let last: string | undefined;
    try {
      await db.transaction(async (tx) => {
        await timeouts(tx);
        const rows = toRows<SessionRow>(
          await tx.execute(sql`SELECT s.id, s.org_id AS "orgId",
              s.last_answer_entry_id::float8 AS answer, s.last_read_entry_id::float8 AS read
            FROM chat_sessions s
            WHERE ${UNIFIED_TRANSCRIPT.unconverted} AND s.id > ${after}
            ORDER BY s.id LIMIT ${batchSize}
            FOR UPDATE OF s`),
        );
        last = rows.at(-1)?.id;
        if (rows.length === 0) return;
        const stored = await tx
          .select({
            sessionId: chatMessages.sessionId,
            seq: chatMessages.seq,
            messageId: chatMessages.messageId,
            content: chatMessages.content,
            runSpaceId: runs.spaceId,
          })
          .from(chatMessages)
          .innerJoin(chatSessions, eq(chatSessions.id, chatMessages.sessionId))
          .leftJoin(
            runs,
            and(
              eq(runs.orgId, chatSessions.orgId),
              sql`${runs.id} = substring(${chatMessages.messageId} from ${sql.raw(String(NOTICE_PREFIX.length + 1))})`,
            ),
          )
          .where(
            inArray(
              chatMessages.sessionId,
              rows.map((row) => row.id),
            ),
          )
          .orderBy(asc(chatMessages.sessionId), asc(chatMessages.seq));
        for (const session of rows) {
          const messages = stored
            .filter((row) => row.sessionId === session.id)
            .map((row) => ({
              seq: row.seq,
              messageId: row.messageId,
              content: currentContent(
                row,
                row.runSpaceId ? { orgId: session.orgId, runSpaceId: row.runSpaceId } : undefined,
              ),
            }));
          const converted = convertConversation(session.id, messages);
          if (converted.ok) await writeConversation(tx, session, messages, converted);
          else result.unconvertible.push({ sessionId: session.id, problems: converted.problems });
        }
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) throw error;
    }
    return last;
  }

  let after: string | undefined = "";
  while ((after = await convertBatch(after)) !== undefined) {
    out(`  conversations through ${after}: ${result.conversations} converted`);
  }

  if (apply) {
    for (;;) {
      const deleted = await db.transaction(async (tx) => {
        await timeouts(tx);
        const rows = await tx.execute(sql`DELETE FROM run_logs
          WHERE id IN (SELECT id FROM run_logs ORDER BY id LIMIT ${runLogsBatchSize})
          RETURNING id`);
        return toRows(rows).length;
      });
      if (deleted === 0) break;
      result.runLogs += deleted;
      out(`  run log rows deleted: ${result.runLogs}`);
    }
  } else {
    const [row] = toRows<{ rows: number }>(
      await db.execute(sql`SELECT count(*)::int AS rows FROM run_logs`),
    );
    result.runLogs = row?.rows ?? 0;
  }

  table(
    [
      "conversations",
      "entries",
      "empty messages",
      "summaries dropped",
      "unconvertible",
      "run log rows",
    ],
    [
      [
        String(result.conversations),
        String(result.entries),
        String(result.emptyMessages),
        String(result.droppedSummaries),
        String(result.unconvertible.length),
        `${result.runLogs}${apply ? " deleted" : " to delete"}`,
      ],
    ],
  ).forEach(out);
  if (result.unconvertible.length > 0) {
    out("unconvertible conversations (nothing written; fix by hand, then re-run):");
    for (const { sessionId, problems } of result.unconvertible) {
      for (const problem of problems) out(`  ${sessionId} seq ${problem.seq}: ${problem.reason}`);
    }
  }
  if (!apply) {
    out("0074: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  const left = await PENDING_DATA_SCRIPTS.find((e) => e.script === SCRIPT)!.pending(db);
  out(`left for the boot guard: ${left}`);
  if (left !== 0) throw new Error(`${left} left (conversations not converted, or run log rows)`);
  out("0074: APPLIED — committed.");
  return result;
}

function positiveInt(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        apply: { type: "boolean" },
        "batch-size": { type: "string" },
        "run-logs-batch-size": { type: "string" },
      },
      strict: true,
    });
    const apply = values.apply === true;
    const batchSize = positiveInt("--batch-size", values["batch-size"]);
    const runLogsBatchSize = positiveInt("--run-logs-batch-size", values["run-logs-batch-size"]);
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0074 — ${apply ? "APPLY" : "DRY RUN"}`);
    const result = await runUnifiedTranscript({ apply, out, batchSize, runLogsBatchSize });
    code = result.unconvertible.length > 0 ? 1 : 0;
  } catch (error) {
    process.stdout.write(`0074: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
