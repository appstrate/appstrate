// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  EMPTY_TRANSCRIPT,
  parseTranscriptEntries,
  transcriptFrameAction,
  transcriptReducer,
  type TranscriptAction,
  type TranscriptState,
} from "../src/transcript/transcript-state.ts";

function text(id: string, content: string): PublicTranscriptEntry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content }],
  };
}

function reduce(actions: TranscriptAction[], from: TranscriptState = EMPTY_TRANSCRIPT) {
  return actions.reduce(transcriptReducer, from);
}

const partial = (seq: number, content: string): TranscriptAction => ({
  type: "partial",
  partial: { turn_id: "trn_1", message: "m1", seq, parts: [{ index: 0, type: "text", content }] },
});

const delta = (seq: number, piece: string): TranscriptAction => ({
  type: "delta",
  delta: { turn_id: "trn_1", message: "m1", seq, type: "text", index: 0, delta: piece },
});

describe("transcriptReducer — entries", () => {
  it("resumes after the highest entry held", () => {
    const state = reduce([{ type: "entries", entries: [text("1", "a"), text("2", "b")] }]);
    expect(state.lastId).toBe("2");
    const next = reduce([{ type: "entries", entries: [text("3", "c")] }], state);
    expect(next.entries.map((e) => e.id)).toEqual(["1", "2", "3"]);
    expect(next.lastId).toBe("3");
  });

  it("keeps an entry once across a page and the stream replaying it", () => {
    const state = reduce([
      { type: "entries", entries: [text("1", "a"), text("2", "b")] },
      { type: "entries", entries: [text("2", "b")] },
      { type: "entries", entries: [text("2", "b"), text("3", "c")] },
    ]);
    expect(state.entries.map((e) => e.id)).toEqual(["1", "2", "3"]);
  });

  it("puts another path in place of what is held, an entry of both kept as it is", () => {
    const state = reduce([
      { type: "entries", entries: [text("1", "a"), text("2", "b"), text("3", "c")] },
      partial(1, "en cours"),
    ]);
    const next = reduce([{ type: "replaced", entries: [text("1", "a"), text("7", "d")] }], state);
    expect(next.entries.map((e) => e.id)).toEqual(["1", "7"]);
    expect(next.entries[0]).toBe(state.entries[0]!);
    expect(next.lastId).toBe("7");
    expect(next.live).toEqual([]);
    // What streams next resumes after the new path's last entry.
    const after = reduce([{ type: "entries", entries: [text("8", "e")] }], next);
    expect(after.entries.map((e) => e.id)).toEqual(["1", "7", "8"]);
  });

  it("returns the same state when nothing new arrives", () => {
    const state = reduce([{ type: "entries", entries: [text("1", "a")] }]);
    expect(transcriptReducer(state, { type: "entries", entries: [text("1", "a")] })).toBe(state);
  });

  it("orders entries whose notifications crossed by position, numerically", () => {
    const state = reduce([
      { type: "entries", entries: [text("9", "a")] },
      { type: "entries", entries: [text("11", "c")] },
      { type: "entries", entries: [text("10", "b")] },
    ]);
    expect(state.entries.map((e) => e.id)).toEqual(["9", "10", "11"]);
    expect(state.lastId).toBe("11");
  });
});

describe("transcriptReducer — the message in progress", () => {
  it("goes partial → delta → settled, the entry landing before settled", () => {
    let state = reduce([partial(1, "Hel"), delta(2, "lo")]);
    expect(state.live).toEqual([
      {
        turn_id: "trn_1",
        message: "m1",
        seq: 2,
        parts: [{ index: 0, type: "text", content: "Hello" }],
      },
    ]);
    state = reduce(
      [
        { type: "entries", entries: [text("4", "Hello")] },
        { type: "settled", message: "m1" },
      ],
      state,
    );
    expect(state.live).toEqual([]);
    expect(state.entries.map((e) => e.id)).toEqual(["4"]);
  });

  it("starts a message from its first delta", () => {
    const state = reduce([delta(1, "Hi")]);
    expect(state.live[0]?.parts).toEqual([{ index: 0, type: "text", content: "Hi" }]);
  });

  it("drops a delta it already holds and one past a gap", () => {
    const state = reduce([partial(2, "ab"), delta(2, "X"), delta(4, "Y")]);
    expect(state.live[0]).toMatchObject({ seq: 2, parts: [{ content: "ab" }] });
  });

  it("lets a newer partial fill a gap, and ignores an older one", () => {
    const state = reduce([partial(1, "a"), delta(3, "c"), partial(3, "abc"), partial(2, "ab")]);
    expect(state.live[0]).toMatchObject({ seq: 3, parts: [{ content: "abc" }] });
  });

  it("starts nothing from a late piece of a settled message", () => {
    const state = reduce([
      partial(1, "a"),
      { type: "settled", message: "m1" },
      delta(2, "b"),
      partial(2, "ab"),
    ]);
    expect(state.live).toEqual([]);
  });

  it("drops the message in progress on reconnection, the stream resending its partial", () => {
    let state = reduce([partial(1, "He"), delta(2, "l")]);
    state = reduce([{ type: "reopened" }], state);
    expect(state.live).toEqual([]);
    state = reduce([partial(4, "Hello"), delta(5, "!")], state);
    expect(state.live[0]).toMatchObject({ seq: 5, parts: [{ content: "Hello!" }] });
  });

  it("completes on `end`, dropping a message that will never settle", () => {
    let state = reduce([{ type: "entries", entries: [text("3", "x")] }, partial(1, "He")]);
    expect(state.complete).toBe(false);
    state = reduce([{ type: "ended" }], state);
    expect(state.complete).toBe(true);
    expect(state.live).toEqual([]);
    expect(state.entries.map((e) => e.id)).toEqual(["3"]);
  });

  it("settles a message whose settled frame was missed when its entry arrives after reconnecting", () => {
    let state = reduce([partial(1, "He")]);
    state = reduce(
      [{ type: "reopened" }, { type: "entries", entries: [text("7", "Hello")] }],
      state,
    );
    expect(state.live).toEqual([]);
    expect(state.entries.map((e) => e.id)).toEqual(["7"]);
  });
});

describe("transcriptFrameAction", () => {
  it("reads each frame kind through its schema", () => {
    expect(transcriptFrameAction({ event: "entry", data: JSON.stringify(text("3", "x")) })).toEqual(
      { type: "entries", entries: [text("3", "x")] },
    );
    expect(
      transcriptFrameAction({
        event: "settled",
        data: JSON.stringify({ turn_id: "t", message: "m" }),
      }),
    ).toEqual({ type: "settled", message: "m" });
    expect(
      transcriptFrameAction({
        event: "delta",
        data: JSON.stringify({
          turn_id: "t",
          message: "m",
          seq: 1,
          type: "text",
          index: 0,
          delta: "a",
        }),
      }),
    ).toMatchObject({ type: "delta" });
  });

  it("reads `end`, which carries no data, as the transcript complete", () => {
    expect(transcriptFrameAction({ event: "end", data: "" })).toEqual({ type: "ended" });
  });

  it("drops keep-alives, unknown events and frames that do not parse", () => {
    expect(transcriptFrameAction({ event: "ping", data: "" })).toBeNull();
    expect(transcriptFrameAction({ event: "other", data: "{}" })).toBeNull();
    expect(transcriptFrameAction({ event: "entry", data: "{" })).toBeNull();
    expect(transcriptFrameAction({ event: "delta", data: JSON.stringify({ seq: 0 }) })).toBeNull();
  });
});

describe("parseTranscriptEntries", () => {
  it("keeps what reads as an entry", () => {
    expect(parseTranscriptEntries([text("1", "a"), { id: "2" }])).toEqual([text("1", "a")]);
  });
});

describe("transcriptReducer — the entry retires its message in progress", () => {
  const streamed = (id: string, content: string, message?: string): PublicTranscriptEntry => ({
    ...text(id, content),
    ...(message === undefined ? {} : { message }),
  });

  it("drops the message of the entry's key with no settled frame, and ignores its late delta", () => {
    let state = reduce([partial(1, "Hel"), delta(2, "lo")]);
    state = reduce([{ type: "entries", entries: [streamed("4", "Hello", "m1")] }], state);
    expect(state.live).toEqual([]);
    expect(state.entries.map((e) => e.id)).toEqual(["4"]);
    state = reduce([delta(3, "!"), partial(3, "Hello!")], state);
    expect(state.live).toEqual([]);
    expect(state.entries).toHaveLength(1);
  });

  it("leaves a message in progress alone when the entry carries no key, settled retiring it", () => {
    let state = reduce([partial(1, "Hel")]);
    state = reduce([{ type: "entries", entries: [text("4", "other")] }], state);
    expect(state.live).toHaveLength(1);
    state = reduce([{ type: "settled", message: "m1" }], state);
    expect(state.live).toEqual([]);
  });

  it("leaves a message of another key alone", () => {
    const state = reduce([
      partial(1, "Hel"),
      { type: "entries", entries: [streamed("4", "x", "m2")] },
    ]);
    expect(state.live.map((m) => m.message)).toEqual(["m1"]);
  });

  const turnEnd = (id: string, turn: string): TranscriptAction => ({
    type: "entries",
    entries: [
      {
        kind: "step",
        level: "info",
        id,
        turn_id: turn,
        type: "turn_end",
        data: { finish_reason: "cancelled" },
      },
    ],
  });

  it("retires an abandoned live message when its turn ends even if settled was lost", () => {
    const finished = reduce([delta(1, "fragment A"), turnEnd("2", "trn_1")]);
    expect(finished.live).toHaveLength(0);
    expect(reduce([partial(2, "late fragment")], finished).live).toHaveLength(0);
  });

  it("keeps a live message of another turn when a turn ends", () => {
    const other: TranscriptAction = {
      type: "partial",
      partial: {
        turn_id: "trn_2",
        message: "m2",
        seq: 1,
        parts: [{ index: 0, type: "text", content: "b" }],
      },
    };
    const state = reduce([delta(1, "a"), other, turnEnd("3", "trn_1")]);
    expect(state.live.map((m) => m.message)).toEqual(["m2"]);
  });

  it("ignores a late delta of an ended turn", () => {
    const state = reduce([turnEnd("1", "trn_1")]);
    expect(reduce([delta(1, "late")], state)).toBe(state);
  });

  it("returns the same state for a turn end already held", () => {
    const state = reduce([turnEnd("1", "trn_1")]);
    expect(reduce([turnEnd("1", "trn_1")], state)).toBe(state);
  });
});
