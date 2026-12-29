// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { transcriptItems } from "@appstrate/ui/transcript/rows";
import {
  runLaunches,
  runTurnRows,
  transcriptOutput,
  transcriptOutputCall,
} from "../run-transcript-facts";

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

  it("reads each request's wait for its first token, its latency and the window it ran against off its message", () => {
    const [row] = runTurnRows([
      {
        id: "1",
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [],
        usage: { input_tokens: 10, output_tokens: 1 },
        time_to_first_token_ms: 800,
        latency_ms: 1200,
        context_window: 200_000,
        context_window_assumed: true,
      },
    ]);
    expect(row).toMatchObject({
      timeToFirstTokenMs: 800,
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

describe("transcriptOutputCall", () => {
  const call = (id: string, name: string, is_error: boolean, client?: true) =>
    [
      { role: "assistant", part: { type: "tool_call", id, name, arguments: {}, client } },
      { role: "tool", part: { type: "tool_call_response", id, response: "ok", is_error } },
    ].map(({ role, part }) => ({
      id: `${role}-${id}`,
      turn_id: "trn_1",
      kind: "message",
      role,
      parts: [part],
    })) as PublicTranscriptEntry[];
  const found = (...entries: PublicTranscriptEntry[][]) =>
    transcriptOutputCall(transcriptItems(entries.flat(), [], { running: false }))?.callId;

  it("is the last one that recorded an output: none refused, none of the application's own", () => {
    expect(found(call("a", "output", true), call("b", "output", false))).toBe("b");
    expect(found(call("b", "output", false), call("c", "output", true))).toBe("b");
    expect(
      found(call("d", "crm__output", false), call("e", "output", false, true)),
    ).toBeUndefined();
  });
});

describe("runLaunches", () => {
  const launchesOf = (entries: PublicTranscriptEntry[]) =>
    runLaunches(entries, transcriptItems(entries, [], { running: false }));
  const launch = (tool_call_id: string, runId: string): PublicTranscriptEntry => ({
    id: `launch-${runId}`,
    turn_id: "trn_1",
    kind: "step",
    type: "run_launched",
    level: "info",
    data: { tool_call_id, runId, spaceId: "spc_a", packageId: "@acme/reporter" },
  });
  const call = (id: string, name: string): PublicTranscriptEntry => ({
    id: `call-${id}`,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "tool_call", id, name, arguments: {} }],
  });

  it("tells the sub-runs the platform's own tool launched from the runs an MCP tool did", () => {
    expect(
      launchesOf([
        call("c1", "appstrate_platform__start_run"),
        launch("c1", "run_sub"),
        call("c2", "appstrate__start_run"),
        launch("c2", "run_mcp"),
        call("c3", "start_run"),
        launch("c3", "run_inline"),
      ]),
    ).toEqual({ subRuns: 1, mcpRuns: ["run_mcp", "run_inline"] });
  });

  it("counts a launch whose call is not in the transcript with the MCP ones, which are asked for", () => {
    expect(launchesOf([launch("gone", "run_x")])).toEqual({ subRuns: 0, mcpRuns: ["run_x"] });
  });

  it("tells apart two launches made under one id, by the call each went to", () => {
    expect(
      launchesOf([
        call("call_1", "appstrate_platform__start_run"),
        launch("call_1", "run_sub"),
        { ...call("call_1", "appstrate__start_run"), id: "later" },
        launch("call_1", "run_mcp"),
      ]),
    ).toEqual({ subRuns: 1, mcpRuns: ["run_mcp"] });
  });

  it("counts neither a call that launched nothing nor the ends told to the run", () => {
    const ended: PublicTranscriptEntry = {
      id: "end",
      turn_id: "trn_1",
      kind: "step",
      type: "child_run_ended",
      level: "info",
      data: {},
    };
    expect(launchesOf([])).toEqual({ subRuns: 0, mcpRuns: [] });
    expect(launchesOf([call("c1", "appstrate_platform__start_run"), ended])).toEqual({
      subRuns: 0,
      mcpRuns: [],
    });
  });
});
