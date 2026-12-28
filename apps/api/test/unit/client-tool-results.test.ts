// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  answerPendingCalls,
  type ClientToolResult,
} from "../../src/services/client-tool-results.ts";

const call = (id: string, name: string, client = true) => ({
  type: "tool_call" as const,
  id,
  name,
  arguments: {},
  ...(client ? { client: true as const } : {}),
});
const answer = (id: string): TranscriptEntryBody => ({
  kind: "message",
  role: "tool",
  parts: [{ type: "tool_call_response", id, response: "done", is_error: false }],
});
const said = (...parts: ReturnType<typeof call>[]): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  finish_reason: "tool_call",
  parts: [{ type: "text", content: "Asking." }, ...parts],
});

const TURN = [
  said(call("call_a", "ask_question"), call("call_s", "search", false), call("call_b", "open")),
  answer("call_s"),
];

const refusal = (turn: TranscriptEntryBody[], results: ClientToolResult[]) => {
  try {
    answerPendingCalls(turn, results);
  } catch (err) {
    const { status, code, param, message } = err as Record<string, unknown>;
    return { status, code, param, message };
  }
  return undefined;
};
const refused = (message: string) => ({
  status: 400,
  code: "invalid_request",
  param: "input",
  message,
});

describe("answerPendingCalls", () => {
  it("writes one entry per result, in the order of the calls, as the loop writes a tool result", () => {
    const results = [
      { callId: "call_b", output: "opened" },
      { callId: "call_a", output: "" },
    ];
    expect(answerPendingCalls(TURN, results)).toEqual(
      [
        ["call_a", "ask_question", ""],
        ["call_b", "open", "opened"],
      ].map(([id, name, text]) => ({
        kind: "message",
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id,
            name,
            response: { content: [{ type: "text", text }] },
            is_error: false,
          },
        ],
      })) as TranscriptEntryBody[],
    );
  });

  it("owes nothing for the calls the platform answered, nor for no call at all", () => {
    expect(answerPendingCalls([said(call("call_a", "ask")), answer("call_a")], [])).toEqual([]);
    expect(answerPendingCalls([], [])).toEqual([]);
  });

  it("refuses a pending call left without its result", () => {
    expect(refusal(TURN, [{ callId: "call_a", output: "Blue." }])).toEqual(
      refused("No tool output found for function call call_b."),
    );
  });

  it("refuses a result no pending call waits for: unknown, the platform's own, or given twice", () => {
    const a = { callId: "call_a", output: "Blue." };
    const b = { callId: "call_b", output: "opened" };
    for (const [results, id] of [
      [[a, b, { callId: "call_x", output: "" }], "call_x"],
      [[a, b, { callId: "call_s", output: "" }], "call_s"],
      [[a, a, b], "call_a"],
    ] as const) {
      expect(refusal(TURN, [...results])).toEqual(
        refused(`No tool call found for function call output with call_id ${id}.`),
      );
    }
  });

  it("refuses an output the store would cut", () => {
    const turn = [said(call("call_a", "ask_question"))];
    const sized = (length: number) => [{ callId: "call_a", output: "x".repeat(length) }];
    expect(refusal(turn, sized(500 * 1024))).toBeUndefined();
    expect(refusal(turn, sized(512 * 1024))).toEqual(
      refused("The output of function call call_a is too large: 512 KiB at most, as JSON."),
    );
  });

  it("writes what Postgres can store of an output", () => {
    const turn = [said(call("call_a", "ask_question"))];
    const [entry] = answerPendingCalls(turn, [{ callId: "call_a", output: "a\u0000b" }]);
    expect(JSON.stringify(entry)).not.toContain("\\u0000");
  });
});
