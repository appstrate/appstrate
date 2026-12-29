// SPDX-License-Identifier: Apache-2.0

/**
 * What a reader holds of one transcript (a run's or a conversation's), and how each page and each
 * frame of `GET /api/realtime/transcript` moves it. Pure: `use-transcript.ts` drives it.
 *
 * - Entries are kept once each, in position order, whatever order they arrive in (a page, then
 *   the stream resuming after it; two appends whose notifications cross).
 * - A message in progress is held by its `message` key: a `partial` replaces what is held when it
 *   is newer, a `delta` applies only as the next `seq`. The stored entry of an assistant message
 *   carries the `message` key its pieces streamed under: its arrival retires the message in
 *   progress of that key, whether or not `settled` follows. `settled` drops a message that gets
 *   no entry (abandoned). A reconnection drops every message in progress: the stream sends the
 *   partial of each one still running right after the stored entries, and a message that settled
 *   while the connection was down is then already among them.
 * - A turn's end (its `turn_end` step) retires every message in progress of that turn, `settled`
 *   or not, and a piece arriving for an ended turn starts nothing: a message cut short without
 *   its `settled` never lingers into the next turn.
 * - `end` (a run's transcript, once the run is over) completes it, as its last page does when it has
 *   no stream: every entry was sent, and a message still in progress will never settle, so it is
 *   dropped.
 * - A conversation whose path changed is read again from its start: `replaced` puts what was read
 *   in place of what is held, in one step.
 */

import {
  applyTranscriptDelta,
  publicTranscriptEntrySchema,
  TRANSCRIPT_STREAM_EVENT_SCHEMAS,
  type PublicTranscriptEntry,
  type TranscriptDelta,
  type TranscriptPartial,
} from "@appstrate/core/transcript";
import { SSE_END_EVENT } from "../sse-reconnect.ts";

/** A message the model is writing: every piece up to `seq`. */
export type LiveTranscriptMessage = TranscriptPartial;

export interface TranscriptState {
  /** In position order, each once. */
  entries: readonly PublicTranscriptEntry[];
  /** The messages in progress, in the order they started. */
  live: readonly LiveTranscriptMessage[];
  /** The highest position held: where a page or the stream resumes. `null` before any entry. */
  lastId: string | null;
  /** Message keys over, stored or abandoned: a late piece of one starts nothing. */
  settled: ReadonlySet<string>;
  /** Turns whose `turn_end` is held: what is live for one is dropped, and nothing starts for it. */
  endedTurns: ReadonlySet<string>;
  /** Read to its end: every entry is held, nothing more comes. */
  complete: boolean;
}

export const EMPTY_TRANSCRIPT: TranscriptState = {
  entries: [],
  live: [],
  lastId: null,
  settled: new Set(),
  endedTurns: new Set(),
  complete: false,
};

export type TranscriptAction =
  | { type: "entries"; entries: readonly PublicTranscriptEntry[] }
  | { type: "partial"; partial: TranscriptPartial }
  | { type: "delta"; delta: TranscriptDelta }
  | { type: "settled"; message: string }
  /** The stream connected again: what it streams now is sent afresh. */
  | { type: "reopened" }
  /** The stream ended, or there is none to follow: the transcript is complete. */
  | { type: "ended" }
  /** Read again from its start: these entries, and none of those held. */
  | { type: "replaced"; entries: readonly PublicTranscriptEntry[] };

function position(entry: { id: string }): number {
  return Number(entry.id);
}

function mergeEntries(
  held: readonly PublicTranscriptEntry[],
  incoming: readonly PublicTranscriptEntry[],
): readonly PublicTranscriptEntry[] {
  const known = new Set(held.map((entry) => entry.id));
  const added = incoming.filter((entry) => {
    if (known.has(entry.id)) return false;
    known.add(entry.id);
    return true;
  });
  if (added.length === 0) return held;
  const appended = [...held, ...added];
  // Appends in order are the common case: sort only when one lands before an earlier one.
  const ordered = appended.every(
    (entry, i) => i === 0 || position(appended[i - 1]!) < position(entry),
  );
  return ordered ? appended : appended.sort((a, b) => position(a) - position(b));
}

function replaceLive(
  live: readonly LiveTranscriptMessage[],
  next: LiveTranscriptMessage,
): readonly LiveTranscriptMessage[] {
  const at = live.findIndex((message) => message.message === next.message);
  if (at === -1) return [...live, next];
  return live.map((message, index) => (index === at ? next : message));
}

export function transcriptReducer(
  state: TranscriptState,
  action: TranscriptAction,
): TranscriptState {
  switch (action.type) {
    case "entries": {
      const entries = mergeEntries(state.entries, action.entries);
      const streamed = action.entries.flatMap((entry) =>
        entry.kind === "message" && entry.role === "assistant" && entry.message !== undefined
          ? [entry.message]
          : [],
      );
      const retiring = streamed.filter(
        (key) => !state.settled.has(key) || state.live.some((message) => message.message === key),
      );
      const ending = action.entries.flatMap((entry) =>
        entry.kind === "step" && entry.type === "turn_end" && !state.endedTurns.has(entry.turn_id)
          ? [entry.turn_id]
          : [],
      );
      const ended =
        ending.length === 0 ? state.endedTurns : new Set([...state.endedTurns, ...ending]);
      const heldBack = (message: LiveTranscriptMessage): boolean =>
        retiring.includes(message.message) || ended.has(message.turn_id);
      const retires = state.live.some(heldBack);
      if (entries === state.entries && retiring.length === 0 && ending.length === 0 && !retires) {
        return state;
      }
      const next: TranscriptState = {
        ...state,
        settled: retiring.length === 0 ? state.settled : new Set([...state.settled, ...retiring]),
        endedTurns: ended,
        live: retires ? state.live.filter((message) => !heldBack(message)) : state.live,
      };
      if (entries === state.entries) return next;
      return { ...next, entries, lastId: entries[entries.length - 1]?.id ?? null };
    }
    case "partial": {
      const { partial } = action;
      if (state.settled.has(partial.message) || state.endedTurns.has(partial.turn_id)) return state;
      const held = state.live.find((message) => message.message === partial.message);
      if (held && held.seq >= partial.seq) return state;
      return { ...state, live: replaceLive(state.live, partial) };
    }
    case "delta": {
      const { delta } = action;
      if (state.settled.has(delta.message) || state.endedTurns.has(delta.turn_id)) return state;
      const held = state.live.find((message) => message.message === delta.message) ?? {
        turn_id: delta.turn_id,
        message: delta.message,
        seq: 0,
        parts: [],
      };
      // Past a gap the piece waits for nothing: the partial that fills it replaces the message.
      if (delta.seq !== held.seq + 1) return state;
      return { ...state, live: replaceLive(state.live, applyTranscriptDelta(held, delta)) };
    }
    case "settled": {
      const settled = new Set(state.settled).add(action.message);
      return {
        ...state,
        settled,
        live: state.live.filter((message) => message.message !== action.message),
      };
    }
    case "reopened":
      return state.live.length === 0 ? state : { ...state, live: [] };
    case "ended":
      return { ...state, live: [], complete: true };
    case "replaced": {
      // An entry never changes: one both paths hold stays the same object, and is not drawn again.
      const held = new Map(state.entries.map((entry) => [entry.id, entry]));
      const entries = action.entries.map((entry) => held.get(entry.id) ?? entry);
      return transcriptReducer(EMPTY_TRANSCRIPT, { type: "entries", entries });
    }
  }
}

/** The entries of a page that read as entries; anything else is dropped. */
export function parseTranscriptEntries(data: readonly unknown[]): PublicTranscriptEntry[] {
  return data.flatMap((value) => publicTranscriptEntrySchema.safeParse(value).data ?? []);
}

/** The action a stream frame stands for; `null` for a keep-alive or a frame that does not parse. */
export function transcriptFrameAction(frame: {
  event?: string | undefined;
  data: string;
}): TranscriptAction | null {
  if (frame.event === SSE_END_EVENT) return { type: "ended" };
  let json: unknown;
  try {
    json = JSON.parse(frame.data);
  } catch {
    return null;
  }
  switch (frame.event) {
    case "entry": {
      const { data } = publicTranscriptEntrySchema.safeParse(json);
      return data ? { type: "entries", entries: [data] } : null;
    }
    case "partial": {
      const parsed = TRANSCRIPT_STREAM_EVENT_SCHEMAS.partial.safeParse(json);
      return parsed.success ? { type: "partial", partial: parsed.data } : null;
    }
    case "delta": {
      const parsed = TRANSCRIPT_STREAM_EVENT_SCHEMAS.delta.safeParse(json);
      return parsed.success ? { type: "delta", delta: parsed.data } : null;
    }
    case "settled": {
      const parsed = TRANSCRIPT_STREAM_EVENT_SCHEMAS.settled.safeParse(json);
      return parsed.success ? { type: "settled", message: parsed.data.message } : null;
    }
    default:
      return null;
  }
}
