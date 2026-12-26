// SPDX-License-Identifier: Apache-2.0

/**
 * How the platform shows each call the turn forwards to it: read from the progress notification it
 * sends before running the call, and stamped on the `tool_call` part the turn stores.
 */

import {
  TOOL_PRESENTATION_META_KEY,
  readToolPresentation,
  type ToolPresentation,
} from "@appstrate/core/mcp-presentation";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import type { ReceivedProgress } from "@appstrate/mcp-transport";

type AssistantEntry = Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>;

export interface CallPresentations {
  /**
   * Settled by the call's announcement, `undefined` once it ended or the turn closed without one.
   * No promise for a tool the platform does not serve: nothing announces its calls.
   */
  of(toolName: string, toolCallId: string): Promise<ToolPresentation | undefined> | undefined;
  /** A progress notification of call `toolCallId`: read when it is the announcement. */
  heard(toolCallId: string, progress: ReceivedProgress): void;
  ended(toolCallId: string): void;
  /** The turn is over: a call still waited for stays unstamped. */
  close(): void;
}

/** `message`, its announced calls stamped: a promise while a forwarded one is still waited for. */
export function presentedCalls(
  message: AssistantEntry,
  presentations: CallPresentations,
): AssistantEntry | Promise<AssistantEntry> {
  // The loop runs no call of a message that failed or was stopped: nothing would announce them.
  if (message.finish_reason === "error" || message.finish_reason === "cancelled") return message;
  const awaited = message.parts.map((part) =>
    part.type === "tool_call" ? presentations.of(part.name, part.id) : undefined,
  );
  if (awaited.every((wait) => wait === undefined)) return message;
  return Promise.all(awaited.map((wait) => Promise.resolve(wait))).then((announced) => ({
    ...message,
    parts: message.parts.map((part, index) => {
      const presentation = announced[index];
      return part.type === "tool_call" && presentation ? { ...part, presentation } : part;
    }),
  }));
}

/** `forwarded`: the tools the platform serves, by the name the model calls. */
export function createCallPresentations(forwarded: ReadonlySet<string>): CallPresentations {
  // What settles each call's waits; settling one twice changes nothing.
  const waits = new Map<string, (presentation: ToolPresentation | undefined) => void>();
  let closed = false;
  return {
    of(toolName, toolCallId) {
      if (!forwarded.has(toolName)) return undefined;
      const { promise, resolve } = Promise.withResolvers<ToolPresentation | undefined>();
      if (closed) resolve(undefined);
      else {
        // Chained: an id a provider gives twice leaves no earlier wait unsettled.
        const earlier = waits.get(toolCallId);
        waits.set(toolCallId, (presentation) => {
          earlier?.(presentation);
          resolve(presentation);
        });
      }
      return promise;
    },
    heard(toolCallId, progress) {
      const meta = progress._meta;
      if (!meta || !Object.hasOwn(meta, TOOL_PRESENTATION_META_KEY)) return;
      waits.get(toolCallId)?.(readToolPresentation(meta));
    },
    ended: (toolCallId) => waits.get(toolCallId)?.(undefined),
    close() {
      closed = true;
      for (const settle of waits.values()) settle(undefined);
    },
  };
}
