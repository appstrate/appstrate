// SPDX-License-Identifier: Apache-2.0

/**
 * The journal of a local MCP server the sidecar does not front with a MITM listener: one row per
 * `tools/call` it forwards (`journalToolCalls`), host NULL, the tool named, outcome `200` for any
 * answer of the server, a failed one flagged on the tool, and why when there is none. How a call's end
 * is read is `toolCallEnd`'s, tested in `packages/mcp-transport`.
 */

import { describe, expect, it } from "bun:test";
import type { AppstrateMcpClient, CallToolResult } from "@appstrate/mcp-transport";
import { journalToolCalls } from "../integrations-boot.ts";
import { recordingJournal } from "./helpers/call-journal.ts";

function clientAnswering(answer: () => Promise<CallToolResult>): AppstrateMcpClient {
  return {
    callTool: answer,
    listTools: async () => ({ tools: [], excluded: [] }),
  } as unknown as AppstrateMcpClient;
}

describe("journalToolCalls", () => {
  it("journals a result and a tool error as 200, with no host", async () => {
    const { journal, calls } = recordingJournal();
    const ok: CallToolResult = { content: [{ type: "text", text: "fine" }] };
    const toolError: CallToolResult = { isError: true, content: [{ type: "text", text: "no" }] };
    const answers = [ok, toolError];
    const client = journalToolCalls(
      clientAnswering(async () => answers.shift()!),
      journal,
    );

    expect(await client.callTool({ name: "a", arguments: {} })).toBe(ok);
    expect(await client.callTool({ name: "b", arguments: {} })).toBe(toolError);
    expect(calls.map(({ durationMs: _, startedAtMs: __, ...call }) => call)).toEqual([
      {
        method: "POST",
        host: null,
        outcome: "200",
        credential: null,
        tool: { name: "a", error: false },
      },
      {
        method: "POST",
        host: null,
        outcome: "200",
        credential: null,
        tool: { name: "b", error: true },
      },
    ]);
  });

  it("journals why a call got no answer, and rethrows its error", async () => {
    const { journal, calls } = recordingJournal();
    const failure = new Error("runner gone");
    const client = journalToolCalls(
      clientAnswering(async () => {
        throw failure;
      }),
      journal,
    );
    for (const signal of [
      undefined,
      AbortSignal.abort(new DOMException("too late", "TimeoutError")),
      AbortSignal.abort(),
    ]) {
      const call = client.callTool({ name: "a", arguments: {} }, signal && { signal });
      expect(await call.catch((err: unknown) => err)).toBe(failure);
    }
    expect(calls.map((c) => [c.outcome, c.tool!.error])).toEqual([
      ["upstream_unreachable", null],
      ["upstream_timeout", null],
      ["cancelled", null],
    ]);
  });

  it("journals nothing for a listing", async () => {
    const { journal, calls } = recordingJournal();
    const client = journalToolCalls(
      clientAnswering(async () => ({ content: [] })),
      journal,
    );
    await client.listTools();
    expect(calls).toEqual([]);
  });
});
