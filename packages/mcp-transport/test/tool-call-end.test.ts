// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createMcpHttpClient,
  httpStatusOf,
  invalidResultOf,
  toolCallEnd,
  wrapClient,
  type CallToolResult,
} from "../src/index.ts";
import { createInProcessPair, handlerFetch, modernMcpHandler } from "../src/testing.ts";

/** The end of a call of `tool`, over a real client that gives up after 20 ms. */
async function endOf(tool: string, signal?: AbortSignal) {
  const descriptor = (name: string) => ({ name, inputSchema: { type: "object" as const } });
  const pair = await createInProcessPair([
    { descriptor: descriptor("ok"), handler: async () => ({ content: [] }) },
    { descriptor: descriptor("fails"), handler: async () => ({ isError: true, content: [] }) },
    {
      descriptor: descriptor("malformed"),
      handler: async () => ({ content: "not a list" }) as unknown as CallToolResult,
    },
    { descriptor: descriptor("hangs"), handler: () => new Promise<never>(() => {}) },
  ]);
  const client = wrapClient(pair.client, pair, signal ? 60_000 : 20);
  try {
    const options = signal ? { signal } : undefined;
    return await toolCallEnd(client.callTool({ name: tool, arguments: {} }, options), signal);
  } finally {
    await client.close();
  }
}

const timeout = () => new DOMException("too late", "TimeoutError");

describe("toolCallEnd", () => {
  it("tells a tool that failed from one that did not, whatever form its failure takes", async () => {
    expect(await endOf("ok")).toEqual({ error: false });
    // An `isError` result, a JSON-RPC error, a result the client refuses.
    for (const tool of ["fails", "unknown", "malformed"]) {
      expect(await endOf(tool)).toEqual({ error: true });
    }
  });

  it("reads a call stopped by its signal: past its deadline, else cancelled", async () => {
    const wrapped = new Error("another integration failed", { cause: timeout() });
    for (const [reason, outcome] of [
      [timeout(), "upstream_timeout"],
      [undefined, "cancelled"],
      ["a reason off the wire", "cancelled"],
      [wrapped, "cancelled"],
    ] as const) {
      const caller = new AbortController();
      setTimeout(() => caller.abort(reason), 10);
      const end = await endOf("hangs", caller.signal);
      expect(end).toEqual({ error: null, outcome, cause: caller.signal.reason });
    }
  });

  it("reads a call that ended by itself without an answer: timed out, else its error alone", async () => {
    expect(await endOf("hangs")).toMatchObject({ error: null, outcome: "upstream_timeout" });
    const ended = (cause: Error) =>
      toolCallEnd(Promise.reject(cause), new AbortController().signal);
    const slow = new Error("fetch failed", { cause: timeout() });
    expect(await ended(slow)).toMatchObject({ error: null, outcome: "upstream_timeout" });
    const gone = new Error("runner gone");
    expect(await ended(gone)).toEqual({ error: null, outcome: undefined, cause: gone });
  });
});

describe("an answer the client cannot take as the call's result", () => {
  let hosts = 0;
  /** How a call of a 2026-07-28 server answering `result` ends, and its error. */
  async function callAnswered(result: object) {
    const base = modernMcpHandler();
    const client = await createMcpHttpClient(`http://end-${++hosts}.test.invalid/mcp`, {
      fetch: handlerFetch(async (request) => {
        const { id, method } = JSON.parse(await request.clone().text()) as Record<string, unknown>;
        return method === "tools/call"
          ? Response.json({ jsonrpc: "2.0", id, result })
          : base(request);
      }),
    });
    try {
      const call = client.callTool({ name: "any" });
      const error = await call.then(
        () => undefined,
        (err: unknown) => err,
      );
      return { end: await toolCallEnd(call, undefined), error };
    } finally {
      await client.close();
    }
  }

  it("is a failed call, said as what the server answered and as no HTTP refusal", async () => {
    const elicit = { method: "elicitation/create", params: { mode: "form", message: "Which?" } };
    for (const [result, said] of [
      [
        { resultType: "input_required", inputRequests: { "HTTP 401": elicit } },
        /^asked for more input before completing the call/,
      ],
      [{ resultType: "task", taskId: "t1", status: "working" }, /^answered with a task/],
      [
        { resultType: "HTTP\n401", content: [] },
        /^answered with a result of type 'HTTP 401', which this client does not support/,
      ],
      [{ content: [] }, /^answered a malformed result: /],
    ] as const) {
      const { end, error } = await callAnswered(result);
      expect(end).toEqual({ error: true });
      expect(invalidResultOf(error)).toMatch(said);
      expect(httpStatusOf(error)).toBeUndefined();
    }
  });
});
