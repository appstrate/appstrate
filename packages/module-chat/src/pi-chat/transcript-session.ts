// SPDX-License-Identifier: Apache-2.0

/**
 * Rebuild a disposable Pi session from a conversation's transcript entries. The transcript is the
 * only durable history: every turn rebuilds `SessionManager.inMemory()` and no Pi JSONL is
 * written. One stored entry projects to at most one Pi message, so an entry's position is the
 * anchor a compaction keeps history from (`kept_from_entry_id` of a `compaction` step).
 *
 * The projection stays thin: orphaned tool calls, cross-model tool-call ids, errored messages
 * and reasoning from another model are Pi's job (`pi-ai/dist/api/transform-messages.js`).
 * Reasoning is handed back with its `signature`; Pi keeps it only when the message's model is
 * the one answering, so a historical message is stamped as the session's own model only when the
 * running preset wrote it (its turn's `turn_end` names the preset). A message the turn did not
 * finish (cancelled, cut short) keeps its text alone: its reasoning was never closed, and a tool
 * call replayed without the reasoning it was paired with is refused by the provider (OpenAI's
 * `function_call` without its `reasoning` item, Anthropic's `tool_use` without its `thinking`).
 * Those calls never ran: Pi executes a message's calls only once it completes.
 */

import type { TranscriptEntry } from "@appstrate/core/transcript";
import { FILE_URI_PREFIX } from "@appstrate/core/file-uri";
import { isImageMime } from "@appstrate/core/mime";
import type { Api, Message, PiCodingAgentSdk } from "@appstrate/runner-pi";
import { ZERO_MODEL_COST } from "@appstrate/runner-pi/model-compat";
import type { FileDelivery } from "../file-input.ts";
import { offerScopeOf, splitJsonText, type OfferScope } from "../connect-offer.ts";
import { logger } from "../logger.ts";
import { readableDirectives } from "../directives.ts";
import { formatBytes } from "@appstrate/core/format";
import { UNNAMED_FILE } from "../ui/run-events.ts";
import { parseTurnEnd } from "../ui/turn-end.ts";
import { runNoticeModelText } from "../run-notice.ts";
import type { AttachmentImages, PiImageContent } from "./attachment-inputs.ts";
import { PI_CHAT_CWD } from "./resource-loader.ts";
import { AGENT_LAUNCH_REPLAY_BUDGET_CHARS, droppedLaunchText } from "../agent-launch.ts";

export interface PiHistoryModel {
  api: Api;
  provider: string;
  model: string;
}

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type UserPart = UserEntry["parts"][number];
type AssistantEntry = Extract<TranscriptEntry, { kind: "message"; role: "assistant" }>;
type AssistantMessage = Extract<Message, { role: "assistant" }>;
type ToolResultMessage = Extract<Message, { role: "toolResult" }>;
type ToolResultContent = ToolResultMessage["content"];
type ToolCallArguments = Extract<
  AssistantMessage["content"][number],
  { type: "toolCall" }
>["arguments"];

/** Stamped on a historical message whose model the transcript does not record. */
const HISTORY_MODEL_SENTINEL = "appstrate-history";

/** The newest summary whose kept history is on the transcript. */
export interface SummaryCheckpoint {
  /** Index in the entries of the first kept entry. */
  startIndex: number;
  /** Index of the `compaction` step: the history it kept ends there. */
  stepIndex: number;
  text: string;
  tokensBefore: number;
  /** Pi's estimate of the context right after it. */
  tokensAfter: number;
}

/** A checkpoint with the tokens its summary, and what is given back beside it, occupy as sent. */
export interface ReplayCheckpoint extends SummaryCheckpoint {
  summaryTokens: number;
}

/** Tokens of a summary as Pi sends it: the user message its `convertToLlm` wraps the summary in. */
export function piSummaryTokens(
  pi: Pick<PiCodingAgentSdk, "convertToLlm" | "estimateTokens">,
  summary: string,
): number {
  return pi
    .convertToLlm([{ role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 }])
    .reduce((sum, message) => sum + pi.estimateTokens(message), 0);
}

/**
 * The newest `compaction` step whose `kept_from_entry_id` names an entry before it. A step whose
 * anchor is not there is skipped for an older one; none = the whole transcript is projected.
 */
export function resolveSummaryCheckpoint(
  entries: readonly TranscriptEntry[],
): SummaryCheckpoint | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== "step" || entry.type !== "compaction") continue;
    const {
      summary,
      tokens_before: tokensBefore,
      tokens_after: tokensAfter,
      kept_from_entry_id: keptFrom,
    } = entry.data;
    if (typeof summary !== "string" || !summary || typeof keptFrom !== "string") continue;
    const startIndex = entries.findIndex(
      (candidate, at) => at < index && candidate.id === keptFrom,
    );
    if (startIndex < 0) {
      logger.warn("chat summary ignored: its kept history is not before it", { entryId: entry.id });
      continue;
    }
    return {
      startIndex,
      stepIndex: index,
      text: summary,
      tokensBefore: typeof tokensBefore === "number" ? tokensBefore : 0,
      tokensAfter: typeof tokensAfter === "number" ? tokensAfter : 0,
    };
  }
  return undefined;
}

function historyUsage(contextTokens: number): AssistantMessage["usage"] {
  return {
    input: contextTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: contextTokens,
    cost: { ...ZERO_MODEL_COST, total: 0 },
  };
}

function record(value: unknown): ToolCallArguments {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as ToolCallArguments;
  }
  return value === undefined ? {} : ({ value } as ToolCallArguments);
}

function json(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** A stored tool response as Pi tool-result content: its text blocks, else pointers, else JSON. */
function toolResultContent(value: unknown, scope: OfferScope): ToolResultContent {
  if (value && typeof value === "object") {
    const content = (value as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const blocks = content.flatMap((part): ToolResultContent => {
        if (!part || typeof part !== "object") return [];
        if ((part as { type?: unknown }).type !== "text") return [];
        return [
          {
            type: "text",
            text: splitJsonText(String((part as { text?: unknown }).text ?? ""), scope).text,
          },
        ];
      });
      if (blocks.length > 0) return blocks;
      const pointers = content.flatMap((part): ToolResultContent => {
        if (!part || typeof part !== "object") return [];
        const type = String((part as { type?: unknown }).type ?? "unknown");
        const mime = (part as { mimeType?: unknown }).mimeType;
        return [{ type: "text", text: `[${type}${mime ? ` ${String(mime)}` : ""}]` }];
      });
      if (pointers.length > 0) return pointers;
    }
  }
  return [{ type: "text", text: json(scope(value).redacted) }];
}

/** How the model reads the files of a user entry and the images riding the request. */
export interface UserTextContext {
  fileDelivery: FileDelivery;
  /** Image parts whose pixels ride this request, by user entry id then URI. */
  sent: AttachmentImages;
  /** What the turn's own PDFs became (`readPromptPdfs`), by URI: the prompt entry only. */
  pdfReceipts?: ReadonlyMap<string, string>;
}

function attachmentLine(
  key: string,
  part: Extract<UserPart, { type: "file" }>,
  context: UserTextContext,
): string {
  let note = "";
  if (isImageMime(part.mime_type)) {
    if (!context.fileDelivery.image) {
      note = " — you cannot view images with this model: say so rather than guess its content";
    } else if (!context.sent.get(key)?.has(part.uri)) {
      note =
        " — its pixels are not part of this request (too old, too large or an unsupported format): say so rather than guess its content";
    }
  }
  const size = part.size !== undefined ? `, ${formatBytes(part.size)}` : "";
  const line = `[Attached file: ${part.name ?? UNNAMED_FILE} — ${part.uri} — ${part.mime_type}${size}${note}]`;
  const receipt =
    part.mime_type === "application/pdf" ? context.pdfReceipts?.get(part.uri) : undefined;
  return receipt ? `${line}\n${receipt}` : line;
}

/**
 * A user entry as the model reads it: a launched agent's instructions in place of the typed text
 * (they embed it), the directives read as `/label`, each file as its pointer line. The one place a
 * user turn becomes model text, on the turn itself and on every replay.
 */
export function userModelText(
  entry: Pick<UserEntry, "id" | "parts">,
  context: UserTextContext,
  /** What a replay reads in place of the launch's instructions (the replay budget). */
  launchText?: string,
): string[] {
  const launch = entry.parts.find((part) => part.type === "agent_launch");
  return entry.parts.flatMap((part): string[] => {
    switch (part.type) {
      case "text": {
        if (launch) return [];
        const text = readableDirectives(part.content).trim();
        return text ? [text] : [];
      }
      case "agent_launch": {
        const text = launchText ?? part.instructions;
        return text ? [text] : [];
      }
      case "file":
        return [attachmentLine(entry.id, part, context)];
      case "integration_resumed":
        return [];
    }
  });
}

/** A message that ended before the model finished it: only its text is handed back. */
function interrupted(finishReason: string | undefined): boolean {
  return finishReason === "cancelled" || finishReason === "length";
}

/**
 * Pi's stop reason for a stored finish reason. A stopped message keeps what it said; one cut at the
 * token limit is a stop too: Pi reads a last `length` message of its own model as an answer to
 * recover, drops it and compacts before the prompt.
 */
function stopReasonOf(
  finishReason: string | undefined,
  hasToolCall: boolean,
): AssistantMessage["stopReason"] {
  if (finishReason === "error") return "error";
  return hasToolCall ? "toolUse" : "stop";
}

export interface ConversationHistory {
  history: Message[];
  /** The transcript entry each `history` message comes from, index for index. */
  origins: string[];
  summary?: { text: string; tokensBefore: number };
  sourceEntryCount: number;
  toolCallCount: number;
  toolResultCount: number;
  contextTokens: number;
}

export interface BuildHistoryOptions {
  estimateTokens: (message: Message) => number;
  /** Tokens every request carries before any history: the system prompt. A floor. */
  baseTokens: number;
  userText: Omit<UserTextContext, "pdfReceipts">;
  checkpoint?: ReplayCheckpoint;
  /**
   * The model now running, as earlier turns recorded it. A message is handed back as the
   * session's own model (Pi then keeps its reasoning) only when both match: the preset alone
   * cannot tell a model repointed under it, the model name alone two presets of one model behind
   * different keys, whose encrypted reasoning neither can read. Absent for an alias, whose backing
   * may have been repointed to another provider since.
   */
  running?: {
    /** The preset id its turns' `turn_end` records (`model_id`). */
    presetId: string;
    /**
     * The `model` its assistant entries record (`TranscriptDriverOptions.model`), which names the
     * model apart from the id the session addresses it by (a proxied turn requests the preset).
     */
    model: string;
  };
}

/**
 * The preset each assistant entry's turn ran on: the `model_id` of the `turn_end` closing it. A
 * turn closed by none (cut off) names no preset.
 */
function turnPresets(entries: readonly TranscriptEntry[]): Map<string, string | undefined> {
  const presets = new Map<string, string | undefined>();
  let open: string[] = [];
  const close = (preset: string | undefined) => {
    for (const id of open) presets.set(id, preset);
    open = [];
  };
  for (const entry of entries) {
    if (entry.kind === "step") {
      if (entry.type !== "turn_end") continue;
      const preset = entry.data.model_id;
      close(typeof preset === "string" ? preset : undefined);
    } else if (entry.role === "user") {
      // A turn's user entry opens it: whatever the previous one left open was never closed.
      close(undefined);
    } else if (entry.role === "assistant") {
      open.push(entry.id);
    }
  }
  close(undefined);
  return presets;
}

/**
 * The Pi messages of the stored entries (the turn's own user entry excluded: it is the prompt),
 * from the checkpoint's kept history on.
 */
export function buildConversationHistory(
  entries: readonly TranscriptEntry[],
  model: PiHistoryModel,
  { estimateTokens, baseTokens, userText, checkpoint, running }: BuildHistoryOptions,
): ConversationHistory {
  let clock = Date.now();
  const nextTimestamp = () => clock++;
  const toolNames = new Map<string, string>();
  const toolArguments = new Map<string, unknown>();
  const history: Message[] = [];
  const origins: string[] = [];
  let toolCallCount = 0;
  let toolResultCount = 0;
  const start = checkpoint?.startIndex ?? 0;
  const kept = entries.slice(start);

  // Launch instructions replayed most recent first within the budget; once one does not fit, every
  // older one is a stub.
  const launchTexts = new Map<string, string>();
  let budget = AGENT_LAUNCH_REPLAY_BUDGET_CHARS;
  for (const entry of [...kept].reverse()) {
    if (entry.kind !== "message" || entry.role !== "user") continue;
    const launch = entry.parts.find((part) => part.type === "agent_launch");
    if (!launch) continue;
    if (launch.instructions.length <= budget) {
      budget -= launch.instructions.length;
    } else {
      budget = 0;
      launchTexts.set(entry.id, droppedLaunchText(launch.name, launch.title));
    }
  }

  // What Pi compares to the session's model: only an entry the running preset wrote may match it.
  const presets = running ? turnPresets(entries) : undefined;
  const historyModelName = (entry: AssistantEntry): string => {
    const recorded = entry.model;
    if (recorded === undefined) return HISTORY_MODEL_SENTINEL;
    if (running && recorded === running.model && presets?.get(entry.id) === running.presetId) {
      return model.model;
    }
    return recorded === model.model ? HISTORY_MODEL_SENTINEL : recorded;
  };

  for (const entry of kept) {
    let message: Message | undefined;
    if (entry.kind === "step") {
      // The chat's final-step prompt is a step of its turn, and the model read it as a user message.
      if (entry.type === "reprompt" && typeof entry.data.text === "string") {
        message = {
          role: "user",
          content: [{ type: "text", text: entry.data.text }],
          timestamp: nextTimestamp(),
        };
      } else if (entry.type === "turn_end") {
        // A run's notice is a turn no model wrote: the model reads it as its own earlier message.
        const { runNotice } = parseTurnEnd(entry.data);
        if (runNotice) {
          message = {
            role: "assistant",
            content: [{ type: "text", text: runNoticeModelText(runNotice) }],
            api: model.api,
            provider: model.provider,
            model: HISTORY_MODEL_SENTINEL,
            usage: historyUsage(0),
            stopReason: "stop",
            timestamp: nextTimestamp(),
          };
        }
      }
    } else if (entry.role === "user") {
      const text = userModelText(entry, userText, launchTexts.get(entry.id));
      const images: PiImageContent[] = [...(userText.sent.get(entry.id)?.values() ?? [])];
      if (text.length > 0 || images.length > 0) {
        message = {
          role: "user",
          content: [...text.map((t) => ({ type: "text" as const, text: t })), ...images],
          timestamp: nextTimestamp(),
        };
      }
    } else if (entry.role === "assistant") {
      const cut = interrupted(entry.finish_reason);
      const content = entry.parts.flatMap((part): AssistantMessage["content"] => {
        switch (part.type) {
          case "text":
            return part.content ? [{ type: "text", text: part.content }] : [];
          case "reasoning":
            // Never without its signature: Pi would hand it to the provider as visible text.
            if (!part.signature || cut) return [];
            return [
              {
                type: "thinking",
                thinking: part.content,
                thinkingSignature: part.signature,
                ...(part.redacted ? { redacted: true } : {}),
              },
            ];
          case "tool_call":
            // Unregistered, so the error result Pi stored for a cut-short call is skipped too.
            if (cut) return [];
            toolNames.set(part.id, part.name);
            toolArguments.set(part.id, part.arguments);
            toolCallCount += 1;
            return [
              { type: "toolCall", id: part.id, name: part.name, arguments: record(part.arguments) },
            ];
        }
      });
      if (content.length > 0) {
        message = {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: historyModelName(entry),
          usage: historyUsage(0),
          stopReason: stopReasonOf(
            entry.finish_reason,
            content.some((block) => block.type === "toolCall"),
          ),
          timestamp: nextTimestamp(),
        };
      }
    } else if (entry.role === "tool") {
      const [part] = entry.parts;
      const toolName = part && toolNames.get(part.id);
      if (part && toolName) {
        const args = record(toolArguments.get(part.id));
        const uri = args.uri;
        // A file read's bytes belong to the turn that read them: the replay keeps a pointer.
        const response =
          !part.is_error && typeof uri === "string" && uri.startsWith(FILE_URI_PREFIX)
            ? `[File content omitted on replay: ${uri}]`
            : part.response;
        toolResultCount += 1;
        message = {
          role: "toolResult",
          toolCallId: part.id,
          toolName,
          content: toolResultContent(
            response,
            offerScopeOf(toolName, {
              arguments: args,
              relayed: (response as { relayed?: unknown } | null)?.relayed === true,
            }),
          ),
          isError: part.is_error,
          timestamp: nextTimestamp(),
        };
      }
    }
    if (message) {
      history.push(message);
      origins.push(entry.id);
    }
  }

  // Pi reads its compaction threshold off the newest assistant's usage: each carries the running
  // estimate of everything up to it, overwritten by this turn's real usage.
  let contextTokens = baseTokens + (checkpoint?.summaryTokens ?? 0);
  for (const message of history) {
    contextTokens += estimateTokens(message);
    if (message.role === "assistant") message.usage = historyUsage(contextTokens);
  }

  return {
    history,
    origins,
    ...(checkpoint
      ? { summary: { text: checkpoint.text, tokensBefore: checkpoint.tokensBefore } }
      : {}),
    sourceEntryCount: entries.length - start,
    toolCallCount,
    toolResultCount,
    contextTokens,
  };
}

/**
 * Pi forwards the session id as the provider's prompt-cache key: stable across a conversation's
 * turns, hashed (the chat id is client-chosen) and org-scoped.
 */
export function piChatSessionId(orgId: string, chatSessionId: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(`${orgId}:${chatSessionId}`)
    .digest("hex")
    .slice(0, 32);
}

interface SessionManagerLike {
  appendMessage(message: Message): string;
  appendCompaction(summary: string, firstKeptEntryId: string | null, tokensBefore: number): string;
  getEntry(id: string): { timestamp: string } | undefined;
}

interface SessionManagerFactory<T extends SessionManagerLike> {
  inMemory(cwd?: string, options?: { id?: string }): T;
}

/**
 * The disposable Pi session of a projected history, and the transcript entry each Pi entry it
 * appended comes from. A summary goes right after the first kept message; Pi ignores an assistant
 * stamped at or before its summary entry, so what follows is restamped past it.
 */
export function reconstructPiSession<T extends SessionManagerLike>(
  SessionManager: SessionManagerFactory<T>,
  turn: Pick<ConversationHistory, "history" | "origins" | "summary">,
  sessionId: string,
): { session: T; origins: Map<string, string> } {
  const session = SessionManager.inMemory(PI_CHAT_CWD, { id: sessionId });
  const origins = new Map<string, string>();
  const append = (message: Message, index: number) => {
    origins.set(session.appendMessage(message), turn.origins[index]!);
  };
  if (!turn.summary) {
    turn.history.forEach(append);
    return { session, origins };
  }
  const [first, ...rest] = turn.history;
  const firstKeptId = first ? session.appendMessage(first) : undefined;
  if (firstKeptId) origins.set(firstKeptId, turn.origins[0]!);
  const compactionId = session.appendCompaction(
    turn.summary.text,
    firstKeptId ?? null,
    turn.summary.tokensBefore,
  );
  const summarizedAt = Date.parse(session.getEntry(compactionId)!.timestamp);
  // One stamp for all of them: later ones would run ahead of a summary Pi makes during the turn.
  rest.forEach((message, index) => append({ ...message, timestamp: summarizedAt + 1 }, index + 1));
  return { session, origins };
}
