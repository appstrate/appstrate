// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { launchedRunCount, runTurnRows, transcriptOutput } from "../run-transcript-facts";

describe("runTurnRows", () => {
  it("is one row per assistant message with usage, its context the prompt the provider saw", () => {
    const rows = runTurnRows([
      {
        id: "1",
        turn_id: "trn_1",
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: "go" }],
      },
      {
        id: "2",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: "a" }],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 5,
        },
      },
      {
        id: "3",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: "b" }],
      },
      {
        id: "4",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: "c" }],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    ]);
    expect(rows).toEqual([
      {
        index: 1,
        contextTokens: 155,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        cacheWriteTokens: 5,
      },
      {
        index: 2,
        contextTokens: 10,
        inputTokens: 10,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ]);
  });

  it("reads each request's latency and the window it ran against off its message", () => {
    const [row] = runTurnRows([
      {
        id: "1",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [],
        usage: { input_tokens: 10, output_tokens: 1 },
        latency_ms: 1200,
        context_window: 200_000,
        context_window_assumed: true,
      },
    ]);
    expect(row).toMatchObject({
      latencyMs: 1200,
      contextWindow: 200_000,
      contextWindowAssumed: true,
    });
  });
});

describe("transcriptOutput", () => {
  it("is the last output the run recorded", () => {
    const output = (id: string, value: unknown): PublicTranscriptEntry => ({
      id,
      turn_id: "trn_1",
      kind: "step",
      type: "output",
      level: "info",
      data: { output: value },
    });
    expect(transcriptOutput([output("1", { a: 1 }), output("2", { a: 2 })])).toEqual({ a: 2 });
    expect(transcriptOutput([output("1", { a: 1 }), output("2", "not an object")])).toEqual({
      a: 1,
    });
    expect(transcriptOutput([])).toBeNull();
  });
});

describe("launchedRunCount", () => {
  const step = (id: string, type: "run_launched" | "child_run_ended"): PublicTranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "step",
    type,
    level: "info",
    data: {},
  });

  it("counts the launches the platform recorded, not the ends told to the run", () => {
    expect(launchedRunCount([])).toBe(0);
    expect(
      launchedRunCount([
        step("1", "run_launched"),
        step("2", "child_run_ended"),
        step("3", "run_launched"),
      ]),
    ).toBe(2);
  });
});
