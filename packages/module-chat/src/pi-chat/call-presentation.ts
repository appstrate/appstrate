// SPDX-License-Identifier: Apache-2.0

/**
 * How each call the turn forwards to the platform is shown, as the platform announces it before
 * running the call: a progress notification carrying `_meta["dev.appstrate/presentation"]`. The
 * turn stamps it on the `tool_call` part it stores, so a call is named from the moment it is made;
 * a response records a presentation only when no announcement gave one.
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
   * The presentation of call `toolCallId` of the tool `toolName`: settled by its announcement,
   * `undefined` once the call ended or the turn closed without one. No promise for a tool the
   * platform does not serve: nothing announces its calls.
   */
  of(toolName: string, toolCallId: string): Promise<ToolPresentation | undefined> | undefined;
  /** A progress notification of call `toolCallId`: read when it is the announcement. */
  heard(toolCallId: string, progress: ReceivedProgress): void;
  /** Call `toolCallId` ended; returns what it was announced as. */
  ended(toolCallId: string): ToolPresentation | undefined;
  /** The turn is over: a call still waited for stays unstamped. */
  close(): void;
}

interface Slot {
  settled: boolean;
  presentation?: ToolPresentation;
  promise: Promise<ToolPresentation | undefined>;
  settle(presentation: ToolPresentation | undefined): void;
}

/**
 * `message` with each call the platform announced stamped with its presentation: the message
 * itself when it holds no forwarded call, else a promise settled once each is announced or ended.
 */
export function presentedCalls(
  message: AssistantEntry,
  presentations: CallPresentations,
): AssistantEntry | Promise<AssistantEntry> {
  const awaited = message.parts.map((part) =>
    part.type === "tool_call" ? presentations.of(part.name, part.id) : undefined,
  );
  if (awaited.every((wait) => wait === undefined)) return message;
  return Promise.all(awaited.map(async (wait) => wait)).then((announced) => ({
    ...message,
    parts: message.parts.map((part, index) => {
      const presentation = announced[index];
      return part.type === "tool_call" && presentation ? { ...part, presentation } : part;
    }),
  }));
}

/** `forwarded`: the tools the platform serves, by the name the model calls. */
export function createCallPresentations(forwarded: ReadonlySet<string>): CallPresentations {
  const slots = new Map<string, Slot>();
  let closed = false;
  const open = (toolCallId: string): Slot => {
    const { promise, resolve } = Promise.withResolvers<ToolPresentation | undefined>();
    const slot: Slot = {
      settled: false,
      promise,
      settle(presentation) {
        if (slot.settled) return;
        slot.settled = true;
        if (presentation) slot.presentation = presentation;
        resolve(presentation);
      },
    };
    if (closed) slot.settle(undefined);
    slots.set(toolCallId, slot);
    return slot;
  };
  const slotOf = (toolCallId: string): Slot => slots.get(toolCallId) ?? open(toolCallId);
  return {
    // A fresh wait per message: a provider may give two calls of a turn the same id.
    of: (toolName, toolCallId) => (forwarded.has(toolName) ? open(toolCallId).promise : undefined),
    heard(toolCallId, progress) {
      const meta = progress._meta;
      if (!meta || !Object.hasOwn(meta, TOOL_PRESENTATION_META_KEY)) return;
      slotOf(toolCallId).settle(readToolPresentation(meta));
    },
    ended(toolCallId) {
      const ending = slotOf(toolCallId);
      ending.settle(undefined);
      return ending.presentation;
    },
    close() {
      closed = true;
      for (const slot of slots.values()) slot.settle(undefined);
    },
  };
}
