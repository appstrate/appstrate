// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The state earlier runs left (checkpoint, pinned slots, memories), one part of the task message
 * per value; and the same parts read back from the conversation a run continues, so that its own
 * message states only what changed. A part is a heading line, then its body: comparing bodies
 * needs no parsing of the values they hold.
 */

import type { TranscriptEntry } from "@appstrate/core/transcript";
import type { ExecutionContext } from "../types/execution-context.ts";

const CHECKPOINT_HEADING = "## Checkpoint";
const MEMORY_HEADING = "## Memory";
const slotHeading = (key: string): string => `### ${key}`;
const SLOT_HEADING = /^### [a-z0-9_]+$/;
const SLOTS_LEAD =
  "## Pinned Slots\n\nNotes earlier runs kept, each under its key (always visible across runs):";

const DELETED = "Deleted since: no longer rely on what it held.";

/** Opens the part that holds the agent's prompt, the last of a task message. */
const PROMPT_MARK = "---\n\n";

export const promptPart = (template: string): string => `${PROMPT_MARK}${template}`;

/** What a conversation holds, as far as its next run is concerned. */
export interface KnownContext {
  /** The body last stated or written under each heading. */
  state: ReadonlyMap<string, string>;
  /** The agent's prompt last given; `undefined` once a summary took it out. */
  prompt: string | undefined;
}

const jsonBlock = (value: unknown): string =>
  `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

const checkpointBody = (checkpoint: unknown): string =>
  "\nThis agent supports stateful operation across runs. " +
  "Your most recent run left the following checkpoint:\n\n" +
  `${jsonBlock(checkpoint)}\n\n` +
  "Use this checkpoint to resume work, avoid reprocessing data, or build on previous results.";

/** Plain strings as they are, for readability; anything else as JSON the agent can parse. */
const slotBody = (value: unknown): string => (typeof value === "string" ? value : jsonBlock(value));

const memoryBody = (memories: NonNullable<ExecutionContext["memories"]>): string =>
  "\nPinned memories (always visible across runs):\n\n" +
  memories
    .map(({ content, createdAt }) =>
      createdAt ? `- ${content} (${new Date(createdAt).toISOString()})` : `- ${content}`,
    )
    .join("\n");

/** The state of `context`, a body per heading, the slots by key: the same state, the same bytes. */
function stateOf({ checkpoint, pinnedSlots, memories }: ExecutionContext): Map<string, string> {
  const state = new Map<string, string>();
  if (checkpoint !== undefined && checkpoint !== null) {
    state.set(CHECKPOINT_HEADING, checkpointBody(checkpoint));
  }
  for (const [key, value] of Object.entries(pinnedSlots ?? {}).sort(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    state.set(slotHeading(key), slotBody(value));
  }
  if (memories?.length) state.set(MEMORY_HEADING, memoryBody(memories));
  return state;
}

/** The parts that state the state of `context`: all of it, or what `known` does not say of it. */
export function stateParts(context: ExecutionContext, known?: KnownContext): string[] {
  const state = stateOf(context);
  for (const heading of known?.state.keys() ?? []) {
    if (!state.has(heading)) state.set(heading, DELETED);
  }
  const stated = [...state].filter(([heading, body]) => known?.state.get(heading) !== body);
  const parts = (of: (heading: string) => boolean) =>
    stated.filter(([heading]) => of(heading)).map(([heading, body]) => `${heading}\n${body}`);
  const slots = parts((heading) => SLOT_HEADING.test(heading));
  return [
    ...parts((heading) => heading === CHECKPOINT_HEADING),
    ...(slots.length > 0 ? [SLOTS_LEAD, ...slots] : []),
    ...parts((heading) => heading === MEMORY_HEADING),
  ];
}

/**
 * What the conversation of `entries` holds: the newest task message or successful `pinTool` call
 * about each value. Give it the entries the model still reads, those a summary replaced left out.
 */
export function readKnownContext(
  entries: readonly TranscriptEntry[],
  pinTool: string,
): KnownContext {
  const state = new Map<string, string>();
  let prompt: string | undefined;
  const pins = new Map<string, { key?: unknown; content?: unknown }>();

  const readPart = (part: string): void => {
    if (part.startsWith(PROMPT_MARK)) prompt = part.slice(PROMPT_MARK.length);
    const end = part.indexOf("\n");
    const heading = part.slice(0, end);
    if (![CHECKPOINT_HEADING, MEMORY_HEADING].includes(heading) && !SLOT_HEADING.test(heading)) {
      return;
    }
    const body = part.slice(end + 1);
    if (body === DELETED) state.delete(heading);
    else state.set(heading, body);
  };

  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.role === "user") {
      for (const part of entry.parts) if (part.type === "text") readPart(part.content);
    } else if (entry.role === "assistant") {
      for (const part of entry.parts) {
        if (part.type !== "tool_call") continue;
        if (part.name === pinTool) pins.set(part.id, (part.arguments ?? {}) as object);
        else pins.delete(part.id);
      }
    } else if (entry.role === "tool") {
      for (const part of entry.parts) {
        const pin = pins.get(part.id);
        if (!pin || part.is_error || typeof pin.key !== "string") continue;
        if (pin.key === "checkpoint") state.set(CHECKPOINT_HEADING, checkpointBody(pin.content));
        else state.set(slotHeading(pin.key), slotBody(pin.content));
      }
    }
  }
  return { state, prompt };
}
