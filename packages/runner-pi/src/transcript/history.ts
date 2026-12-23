// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The Pi messages of stored transcript entries: what the model read, said and was answered, so a
 * new session goes on from there. A provider bills again all that follows the first byte it did
 * not read last time, so each entry projects to the message the model had, byte for byte.
 *
 * What one kind of transcript alone knows (a conversation's attachments, launches and notices; a
 * chain's model per run) comes from its {@link TranscriptHost}.
 *
 * The projection stays thin: orphaned tool calls, cross-model tool-call ids, errored messages
 * and reasoning from another model are Pi's job (`pi-ai/dist/api/transform-messages.js`).
 * Pi keeps a message's reasoning only when its model is the one answering, so a historical message
 * is stamped as the session's own model only when the running model wrote it. A message the model
 * did not finish keeps its text alone: its reasoning was never closed, and a tool call replayed
 * without the reasoning it was paired with is refused by the provider (OpenAI's `function_call`
 * without its `reasoning` item, Anthropic's `tool_use` without its `thinking`).
 */

import {
  isCutPart,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { ZERO_MODEL_COST } from "../model-compat.ts";
import type { Api, Message, PiCodingAgentSdk } from "../pi-sdk.ts";

export interface HistoryModel {
  api: Api;
  provider: string;
  model: string;
}

export type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
export type AssistantEntry = Extract<TranscriptEntry, { kind: "message"; role: "assistant" }>;
export type StepEntry = Extract<TranscriptEntry, { kind: "step" }>;
type UserMessage = Extract<Message, { role: "user" }>;
type AssistantMessage = Extract<Message, { role: "assistant" }>;
type ToolResultMessage = Extract<Message, { role: "toolResult" }>;
type ToolCallArguments = Extract<
  AssistantMessage["content"][number],
  { type: "toolCall" }
>["arguments"];
export type HistoryImage = Extract<
  Exclude<UserMessage["content"], string>[number],
  { type: "image" }
>;

/** What only the surface that recorded the transcript knows of its entries. */
export interface TranscriptHost {
  /** Did the model now running write this message? It alone is given its reasoning back. */
  byRunningModel(entry: AssistantEntry): boolean;
  /** What the model read of a user message. Default: its texts. */
  userContent?(entry: UserEntry): { texts: readonly string[]; images?: readonly HistoryImage[] };
  /** A step the model reads as an earlier message of its own; `undefined` for any other. */
  ownWords?(step: StepEntry): string | undefined;
  /** A stored response as the model may read it again. Default: as stored. */
  toolResponse?(call: { name: string; arguments: unknown }, response: unknown): unknown;
}

/** Stamped on a historical message the running model did not write, or whose model is unknown. */
const HISTORY_MODEL_SENTINEL = "appstrate-history";

/** The newest summary whose kept history is on the transcript. */
export interface SummaryCheckpoint {
  /** Index in the entries of the first kept entry. */
  startIndex: number;
  /** Index of the `compaction` step: the history it kept ends there. */
  stepIndex: number;
  text: string;
  tokensBefore: number;
  tokensAfter: number;
}

/** A checkpoint with the tokens its summary, and what is given back beside it, occupy as sent. */
interface ReplayCheckpoint extends SummaryCheckpoint {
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
 * anchor is not there is skipped for an older one, and `onSkipped` told; none = the whole
 * transcript is projected.
 */
export function resolveSummaryCheckpoint(
  entries: readonly TranscriptEntry[],
  onSkipped?: (stepId: string) => void,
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
      onSkipped?.(entry.id);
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

/** A result block as text: an image's bytes are never stored, so a pointer takes its place. */
function blockText(block: unknown): string {
  const { type, text, mimeType, bytes } = (block ?? {}) as Record<string, unknown>;
  if (type === "text") return String(text ?? "");
  const size = typeof bytes === "number" ? `, ${bytes} bytes` : "";
  return `[${String(type ?? "unknown")}${mimeType ? ` ${String(mimeType)}` : ""}${size}]`;
}

/** A stored response as Pi tool-result content: its blocks, each in its place, else its JSON. */
function resultContent(response: unknown): ToolResultMessage["content"] {
  const content = (response as { content?: unknown } | null | undefined)?.content;
  const texts = Array.isArray(content) ? content.map(blockText) : [json(response)];
  return texts.map((text) => ({ type: "text", text }));
}

/**
 * A message that ended before the model finished it: only its text is handed back. At the output
 * limit, Pi answers each call with an error and goes on: the model read that message whole.
 */
function interrupted({ finish_reason, parts }: AssistantEntry): boolean {
  if (finish_reason === "length") return parts.every((part) => part.type !== "tool_call");
  return finish_reason === "cancelled";
}

/**
 * Pi's stop reason for a stored finish reason. A stopped message keeps what it said; an answer cut
 * at the output limit is a stop too: Pi reads a last `length` message of its own model as an answer
 * to recover, drops it and compacts before the prompt.
 */
function stopReasonOf(
  finishReason: string | undefined,
  hasToolCall: boolean,
): AssistantMessage["stopReason"] {
  if (finishReason === "error") return "error";
  return hasToolCall ? "toolUse" : "stop";
}

/** `own`: the running model wrote it. */
function assistantContent(entry: AssistantEntry, own: boolean): AssistantMessage["content"] {
  const cut = interrupted(entry);
  // Unsigned, it goes back to its model alone, as Pi sent it. What the store cut lost its
  // signature: some providers would be sent it as visible text.
  const handedBack = (part: Extract<AssistantEntry["parts"][number], { type: "reasoning" }>) =>
    !cut && (part.signature !== undefined || (own && !isCutPart(part.content)));
  // A provider refuses an item it named without the reasoning item it came with.
  const named = !cut && entry.parts.every((part) => part.type !== "reasoning" || handedBack(part));
  return entry.parts.flatMap((part): AssistantMessage["content"] => {
    switch (part.type) {
      case "text":
        if (!part.content) return [];
        return [
          {
            type: "text",
            text: part.content,
            ...(named && part.signature ? { textSignature: part.signature } : {}),
          },
        ];
      case "reasoning":
        if (!handedBack(part)) return [];
        return [
          {
            type: "thinking",
            thinking: part.content,
            ...(part.signature ? { thinkingSignature: part.signature } : {}),
            ...(part.redacted ? { redacted: true } : {}),
          },
        ];
      case "tool_call":
        if (cut) return [];
        return [
          { type: "toolCall", id: part.id, name: part.name, arguments: record(part.arguments) },
        ];
    }
  });
}

/** What the model was told through a step, as a user message; `undefined` for any other step. */
function promptOf(
  step: Pick<Extract<TranscriptEntryBody, { kind: "step" }>, "type" | "data">,
): string | undefined {
  const { text, message } = step.data;
  switch (step.type) {
    case "reprompt":
      return typeof text === "string" ? text : typeof message === "string" ? message : undefined;
    case "deadline":
    case "child_run_ended":
    case "child_run_alert":
      return typeof message === "string" ? message : undefined;
    default:
      return undefined;
  }
}

/** The user message `entry` gives the model, as one text; `undefined` when it gives none. */
export function givenText(entry: TranscriptEntryBody): string | undefined {
  if (entry.kind === "step") return promptOf(entry);
  // One block, as the prompt was: Pi takes a prompt's text as one string.
  return entry.role === "user" ? joinedTexts(textParts(entry.parts)) : undefined;
}

const textParts = (parts: UserEntry["parts"]): string[] =>
  parts.flatMap((part) => (part.type === "text" ? [part.content] : []));

const joinedTexts = (texts: readonly string[]): string => texts.join("\n\n");

export interface TranscriptHistory {
  history: Message[];
  /** The transcript entry each `history` message comes from, index for index. */
  origins: string[];
  summary?: { text: string; tokensBefore: number };
  sourceEntryCount: number;
  toolCallCount: number;
  toolResultCount: number;
  contextTokens: number;
}

export interface TranscriptHistoryOptions {
  estimateTokens: (message: Message) => number;
  /** Tokens every request carries before any history: the system prompt. A floor. */
  baseTokens: number;
  checkpoint?: ReplayCheckpoint;
  host: TranscriptHost;
}

/** The Pi messages of `entries` (the coming prompt excluded), from the checkpoint's kept history on. */
export function buildTranscriptHistory(
  entries: readonly TranscriptEntry[],
  model: HistoryModel,
  { estimateTokens, baseTokens, checkpoint, host }: TranscriptHistoryOptions,
): TranscriptHistory {
  let clock = Date.now();
  const nextTimestamp = () => clock++;
  const history: Message[] = [];
  const origins: string[] = [];
  /** The latest call handed back under each id, with its rank: some models use an id again. */
  const calls = new Map<string, { name: string; arguments: unknown; rank: number }>();
  let toolCallCount = 0;
  let toolResultCount = 0;
  /** The last message, while it is news of child runs given in one prompt: the next ones join it. */
  let news: string | undefined;

  const userMessage = (
    text: string | undefined,
    images: readonly HistoryImage[] = [],
  ): Message => ({
    role: "user",
    content: [...(text ? [{ type: "text" as const, text }] : []), ...images],
    timestamp: nextTimestamp(),
  });
  const assistantMessage = (
    content: AssistantMessage["content"],
    over: Pick<AssistantMessage, "model" | "stopReason" | "providerThinkingLevel">,
  ): Message => ({
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    usage: historyUsage(0),
    timestamp: nextTimestamp(),
    ...over,
  });

  const push = (entry: TranscriptEntry, message: Message, at = history.length): void => {
    news = undefined;
    history.splice(at, 0, message);
    origins.splice(at, 0, entry.id);
  };

  const pushStep = (step: StepEntry): void => {
    const own = host.ownWords?.(step);
    if (own !== undefined) {
      push(
        step,
        assistantMessage([{ type: "text", text: own }], {
          model: HISTORY_MODEL_SENTINEL,
          stopReason: "stop",
        }),
      );
      return;
    }
    const prompt = promptOf(step);
    if (prompt === undefined) return;
    const joins =
      (step.type === "child_run_ended" || step.type === "child_run_alert") &&
      step.data.steered !== true;
    if (joins && news !== undefined) {
      const joined = `${news}\n\n${prompt}`;
      history[history.length - 1] = userMessage(joined);
      news = joined;
      return;
    }
    push(step, userMessage(prompt));
    if (joins) news = prompt;
  };

  const pushAssistant = (entry: AssistantEntry): void => {
    const own = host.byRunningModel(entry);
    const content = assistantContent(entry, own);
    // A call left out is answered by a result that is left out too, not by an earlier call's.
    for (const part of entry.parts) if (part.type === "tool_call") calls.delete(part.id);
    // Reasoning alone goes too: a provider refuses it with nothing after it.
    if (content.every((block) => block.type === "thinking")) return;
    for (const block of content) {
      if (block.type !== "toolCall") continue;
      calls.set(block.id, {
        name: block.name,
        arguments: block.arguments,
        rank: toolCallCount,
      });
      toolCallCount += 1;
    }
    const recorded = entry.model;
    push(
      entry,
      assistantMessage(content, {
        // What Pi compares to the session's model: another's message must never match it.
        model: own
          ? model.model
          : recorded === undefined || recorded === model.model
            ? HISTORY_MODEL_SENTINEL
            : recorded,
        stopReason: stopReasonOf(
          entry.finish_reason,
          content.some((block) => block.type === "toolCall"),
        ),
        ...(own && entry.effort ? { providerThinkingLevel: entry.effort } : {}),
      }),
    );
  };

  /** Each response is stored as its call ends; Pi sent them in the order of the calls. */
  const pushResult = (entry: Extract<TranscriptEntry, { role: "tool" }>): void => {
    const [part] = entry.parts;
    // Unknown for a message the model did not finish, whose calls were left out.
    const call = part && calls.get(part.id);
    if (!part || !call) return;
    const response = host.toolResponse
      ? host.toolResponse({ name: call.name, arguments: call.arguments }, part.response)
      : part.response;
    let at = history.length;
    for (; at > 0; at -= 1) {
      const before = history[at - 1]!;
      if (before.role !== "toolResult") break;
      const beside = calls.get(before.toolCallId);
      if (!beside || beside.rank < call.rank) break;
    }
    toolResultCount += 1;
    push(
      entry,
      {
        role: "toolResult",
        toolCallId: part.id,
        toolName: call.name,
        content: resultContent(response),
        isError: part.is_error,
        timestamp: nextTimestamp(),
      },
      at,
    );
  };

  const start = checkpoint?.startIndex ?? 0;
  for (const entry of entries.slice(start)) {
    if (entry.kind === "step") pushStep(entry);
    else if (entry.role === "user") {
      const { texts, images } = host.userContent?.(entry) ?? { texts: textParts(entry.parts) };
      const text = joinedTexts(texts);
      if (text || images?.length) push(entry, userMessage(text, images));
    } else if (entry.role === "assistant") pushAssistant(entry);
    else if (entry.role === "tool") pushResult(entry);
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
