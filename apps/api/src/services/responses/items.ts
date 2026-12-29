// SPDX-License-Identifier: Apache-2.0

/**
 * A run's transcript as the output items of a response: one message per text the agent wrote, one
 * `mcp_call` per tool call, the run's `output` as a last message, then one `function_call` per call
 * handed over to the application, the question the run ended on among them. Reasoning, the messages the
 * run was given, the platform's steps and the calls of these kinds not handed over are no items.
 *
 * One projection serves the streamed answer, the waited one and a later read, so an item has the
 * same id and content in all three: its id names the run, then the key a message streams under, which
 * its stored entry carries, or the entry itself.
 */

import {
  applyTranscriptDelta,
  type PublicTranscriptEntry,
  type TranscriptEntry,
  type TranscriptFinishReason,
  type TranscriptLiveFrame,
  type TranscriptPartial,
} from "@appstrate/core/transcript";
import { isPlainObject } from "@appstrate/core/safe-json";
import type { PendingCall } from "../client-tool-results.ts";
import type {
  FunctionCallItem,
  McpCallItem,
  MessageItem,
  OutputEvent,
  OutputItem,
} from "./schema.ts";

type AssistantEntry = Extract<TranscriptEntry | PublicTranscriptEntry, { role: "assistant" }>;
type ToolCallPart = Extract<AssistantEntry["parts"][number], { type: "tool_call" }>;
type ToolResponsePart = Extract<TranscriptEntry, { role: "tool" }>["parts"][number];

interface Placed<Item> {
  item: Item;
  index: number;
}

interface LiveMessage {
  partial: TranscriptPartial;
  /** Its texts announced so far, by their rank among the message's texts. */
  texts: Placed<MessageItem>[];
}

export interface OutputProjection {
  /** The next stored entry. */
  entry(entry: TranscriptEntry | PublicTranscriptEntry): void;
  /** A piece of a message not stored yet. */
  live(frame: TranscriptLiveFrame): void;
  /** The run has ended with `result`, every entry of it given, and handed `calls` over. */
  finish(result: unknown, calls?: readonly PendingCall[]): void;
  output(): OutputItem[];
}

/** Why a message stopped before its end. */
const CUT_SHORT: ReadonlySet<TranscriptFinishReason> = new Set([
  "length",
  "content_filter",
  "error",
  "cancelled",
]);

/** The project's tools are named `{namespace}__{tool}`; one without a namespace is the platform's. */
function toolOwner(tool: string): { server_label: string; name: string } {
  const cut = tool.indexOf("__");
  return cut > 0
    ? { server_label: tool.slice(0, cut), name: tool.slice(cut + 2) }
    : { server_label: "appstrate", name: tool };
}

/** A tool's result as text: its text blocks when it holds nothing else, else its JSON. */
function resultText(response: unknown): string {
  if (typeof response === "string") return response;
  const content = isPlainObject(response) ? response.content : undefined;
  if (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => isPlainObject(block) && typeof block.text === "string")
  ) {
    return content.map((block: { text: string }) => block.text).join("\n");
  }
  return JSON.stringify(response) ?? "";
}

/** The run an item's id names. */
export function runOfItem(itemId: string): string | undefined {
  return /^(?:msg|mcp|fc)_(run_[^_]+)(?:_|$)/.exec(itemId)?.[1];
}

/** `emit` receives, in order, the events that build the items; none for a read of what is stored. */
export function projectOutput(
  runId: string,
  emit: (event: OutputEvent) => void = () => {},
): OutputProjection {
  /** By `output_index`; `undefined` where an announced message was never stored. */
  const items: (OutputItem | undefined)[] = [];
  /** The messages being written, oldest first. Only the oldest is announced as it is written. */
  const messages = new Map<string, LiveMessage>();
  /** The calls without a response, oldest first, with the id the model gave each. */
  let unanswered: (Placed<McpCallItem> & { callId: string })[] = [];

  function add<Item extends OutputItem>(item: Item): Placed<Item> {
    const index = items.push(item) - 1;
    emit({ type: "response.output_item.added", output_index: index, item: structuredClone(item) });
    return { item, index };
  }

  const done = ({ item, index }: Placed<OutputItem>) =>
    emit({ type: "response.output_item.done", output_index: index, item: structuredClone(item) });

  function openText(id: string): Placed<MessageItem> {
    const placed = add<MessageItem>({
      type: "message",
      id,
      role: "assistant",
      status: "in_progress",
      content: [],
    });
    const part = { type: "output_text" as const, text: "", annotations: [] };
    placed.item.content.push(part);
    emit({
      type: "response.content_part.added",
      output_index: placed.index,
      item_id: id,
      content_index: 0,
      part: { ...part },
    });
    return placed;
  }

  /** Bring an open text to `text`, sending what it adds; a text that restarted is only kept. */
  function write({ item, index }: Placed<MessageItem>, text: string): void {
    const part = item.content[0]!;
    if (text.length > part.text.length && text.startsWith(part.text)) {
      emit({
        type: "response.output_text.delta",
        output_index: index,
        item_id: item.id,
        content_index: 0,
        delta: text.slice(part.text.length),
        logprobs: [],
      });
    }
    part.text = text;
  }

  function closeText(placed: Placed<MessageItem>, status: "completed" | "incomplete"): void {
    const { item, index } = placed;
    const part = item.content[0]!;
    const place = { output_index: index, item_id: item.id, content_index: 0 as const };
    item.status = status;
    emit({ type: "response.output_text.done", ...place, text: part.text, logprobs: [] });
    emit({ type: "response.content_part.done", ...place, part: { ...part } });
    done(placed);
  }

  /** Announce what the oldest message in progress holds, up to its first tool call. */
  function writeOldest(): void {
    const [oldest] = messages;
    if (!oldest) return;
    const [key, { partial, texts }] = oldest;
    let rank = 0;
    for (const part of partial.parts) {
      // What follows a call takes its place after it, and the call has none until it is stored.
      if (part.type === "tool_call") return;
      if (part.type !== "text" || !part.content) continue;
      texts[rank] ??= openText(textId(key, rank));
      write(texts[rank]!, part.content);
      rank += 1;
    }
  }

  /** The message will have no entry: what was announced of it ends, and is no part of the output. */
  function abandon(key: string): void {
    const message = messages.get(key);
    if (!message) return;
    messages.delete(key);
    for (const placed of message.texts) {
      closeText(placed, "incomplete");
      items[placed.index] = undefined;
    }
  }

  function call(part: ToolCallPart, id: string): void {
    const placed = add<McpCallItem>({
      type: "mcp_call",
      id,
      ...toolOwner(part.name),
      arguments: "",
      status: "in_progress",
      output: null,
      error: null,
      approval_request_id: null,
    });
    const place = { output_index: placed.index, item_id: id };
    placed.item.arguments = JSON.stringify(part.arguments ?? {});
    emit({ type: "response.mcp_call.in_progress", ...place });
    emit({ type: "response.mcp_call_arguments.delta", ...place, delta: placed.item.arguments });
    emit({
      type: "response.mcp_call_arguments.done",
      ...place,
      arguments: placed.item.arguments,
    });
    unanswered.push({ ...placed, callId: part.id });
  }

  function answer(part: ToolResponsePart): void {
    const placed = unanswered.find(({ callId }) => callId === part.id);
    if (!placed) return;
    unanswered = unanswered.filter((other) => other !== placed);
    const { item, index } = placed;
    if (part.is_error) {
      item.status = "failed";
      item.error = { type: "mcp_tool_execution_error", content: resultText(part.response) };
    } else {
      item.status = "completed";
      item.output = resultText(part.response);
    }
    emit({ type: `response.mcp_call.${item.status}`, output_index: index, item_id: item.id });
    done(placed);
  }

  function handOver(call: PendingCall, rank: number): void {
    const placed = add<FunctionCallItem>({
      type: "function_call",
      id: `fc_${runId}_${rank}`,
      call_id: call.id,
      name: call.name,
      arguments: "",
      status: "in_progress",
    });
    const { item, index } = placed;
    const place = { output_index: index, item_id: item.id };
    item.arguments = JSON.stringify(call.arguments ?? {});
    item.status = "completed";
    emit({ type: "response.function_call_arguments.delta", ...place, delta: item.arguments });
    emit({ type: "response.function_call_arguments.done", ...place, arguments: item.arguments });
    done(placed);
  }

  function assistant(entry: AssistantEntry): void {
    const key = entry.message;
    const written = key === undefined ? undefined : messages.get(key);
    // Messages follow one another: one begun before a stored one is over, stored or not.
    if (written) {
      for (const older of messages.keys()) {
        if (older === key) break;
        abandon(older);
      }
    }
    if (key !== undefined) messages.delete(key);
    const status =
      entry.finish_reason && CUT_SHORT.has(entry.finish_reason) ? "incomplete" : "completed";
    let rank = 0;
    entry.parts.forEach((part, position) => {
      // Whether the application's call, or a question, was handed over is known once the run has ended.
      if (part.type === "tool_call" && (part.client || part.question)) return;
      if (part.type === "tool_call") return call(part, `mcp_${runId}_${entry.id}_${position}`);
      if (part.type !== "text" || !part.content) return;
      const placed = written?.texts[rank] ?? openText(textId(key ?? entry.id, rank));
      rank += 1;
      write(placed, part.content);
      closeText(placed, status);
    });
    for (const placed of written?.texts.slice(rank) ?? []) {
      closeText(placed, "incomplete");
      items[placed.index] = undefined;
    }
    writeOldest();
  }

  const textId = (message: string, rank: number) => `msg_${runId}_${message}_${rank}`;

  return {
    entry(entry) {
      if (entry.kind !== "message") return;
      if (entry.role === "assistant") assistant(entry);
      if (entry.role === "tool") entry.parts.forEach(answer);
    },
    live({ event, data }) {
      if (event === "settled") {
        abandon(data.message);
      } else {
        const message = messages.get(data.message) ?? {
          partial: { turn_id: data.turn_id, message: data.message, seq: 0, parts: [] },
          texts: [],
        };
        messages.set(data.message, message);
        if (event === "delta") message.partial = applyTranscriptDelta(message.partial, data);
        else if (data.seq > message.partial.seq) message.partial = data;
      }
      writeOldest();
    },
    finish(result, calls = []) {
      for (const key of messages.keys()) abandon(key);
      for (const placed of unanswered.splice(0)) {
        placed.item.status = "incomplete";
        done(placed);
      }
      if (isPlainObject(result) && result.output !== undefined) {
        const placed = openText(`msg_${runId}`);
        write(placed, JSON.stringify(result.output));
        closeText(placed, "completed");
      }
      calls.forEach(handOver);
    },
    output: () => items.filter((item) => item !== undefined),
  };
}
