// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  publishedFileCount,
  publishedFilesWatcher,
  runTurnRows,
  transcriptOutput,
} from "../run-transcript-facts";

const published = (id: string, name: string): PublicTranscriptEntry => ({
  id,
  kind: "step",
  type: "file_published",
  level: "info",
  data: {
    file_id: `fil_${id}`,
    uri: `file://${name}`,
    name,
    mime: "text/plain",
    size: 1,
    sha256: "x",
  },
});

describe("runTurnRows", () => {
  it("is one row per assistant message with usage, its context the prompt the provider saw", () => {
    const rows = runTurnRows([
      { id: "1", kind: "message", role: "user", parts: [{ type: "text", content: "go" }] },
      {
        id: "2",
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
      { id: "3", kind: "message", role: "assistant", parts: [{ type: "text", content: "b" }] },
      {
        id: "4",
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

describe("published files", () => {
  it("counts the files the run published", () => {
    expect(publishedFileCount([published("1", "a.md"), published("2", "b.md")])).toBe(2);
  });

  it("calls a growth news, never the count the page started from", () => {
    const grew = publishedFilesWatcher();
    expect(grew(2)).toBe(false);
    expect(grew(2)).toBe(false);
    expect(grew(3)).toBe(true);
    expect(grew(3)).toBe(false);
    expect(grew(5)).toBe(true);
  });
});
