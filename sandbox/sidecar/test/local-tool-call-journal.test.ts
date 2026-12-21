// SPDX-License-Identifier: Apache-2.0

/**
 * The journal of a local MCP server the sidecar does not front with a MITM listener: one row per
 * `tools/call` it forwards (`journalToolCalls`), host NULL, outcome `200` for any answer of the
 * server and a failure code when there is none.
 */

import { describe, expect, it } from "bun:test";
import {
  isMcpProtocolError,
  wrapClient,
  type AppstrateMcpClient,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { journalToolCalls } from "../integrations-boot.ts";
import { recordingJournal } from "./helpers/call-journal.ts";

function clientAnswering(answer: () => Promise<CallToolResult>): AppstrateMcpClient {
  return {
    callTool: answer,
    listTools: async () => ({ tools: [], excluded: [] }),
  } as unknown as AppstrateMcpClient;
}

const timeoutError = () => {
  const cause = new Error("The operation timed out.");
  cause.name = "TimeoutError";
  return new Error("fetch failed", { cause });
};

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
      { method: "POST", host: null, outcome: "200", credential: null },
      { method: "POST", host: null, outcome: "200", credential: null },
    ]);
  });

  it("journals a JSON-RPC error answer as 200 and rethrows it", async () => {
    const { journal, calls } = recordingJournal();
    const pair = await createInProcessPair([]);
    const client = journalToolCalls(wrapClient(pair.client, pair), journal);
    try {
      const error = await client.callTool({ name: "a", arguments: {} }).catch((e: unknown) => e);
      expect(isMcpProtocolError(error)).toBe(true);
      expect(calls.map((c) => c.outcome)).toEqual(["200"]);
    } finally {
      await client.close();
    }
  });

  it("journals no answer as upstream_timeout or upstream_unreachable", async () => {
    const { journal, calls } = recordingJournal();
    const pair = await createInProcessPair([
      {
        descriptor: { name: "hang", inputSchema: { type: "object" } },
        handler: () => new Promise(() => {}),
      },
    ]);
    const sdk = journalToolCalls(wrapClient(pair.client, pair, 20), journal);
    const failures = [timeoutError(), new Error("runner gone")];
    const fake = journalToolCalls(
      clientAnswering(async () => {
        throw failures.shift()!;
      }),
      journal,
    );
    await expect(sdk.callTool({ name: "hang", arguments: {} })).rejects.toBeDefined();
    const closed = sdk.callTool({ name: "hang", arguments: {} }, { timeoutMs: 60_000 });
    await sdk.close();
    await expect(closed).rejects.toBeDefined();
    for (let i = 0; i < 2; i++) {
      await expect(fake.callTool({ name: "a", arguments: {} })).rejects.toBeDefined();
    }
    expect(calls.map((c) => c.outcome)).toEqual([
      "upstream_timeout",
      "upstream_unreachable",
      "upstream_timeout",
      "upstream_unreachable",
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
