// SPDX-License-Identifier: Apache-2.0

/**
 * `BuildPlatformMcpToolsOptions.fetch` — the seam that keeps the tool layer's
 * platform hops IN-PROCESS.
 *
 * The MCP handshake has always ridden it. `start_run` did not: its ctx took
 * no transport and closed over the global `fetch`, so the launch POST and the
 * whole poll loop opened real loopback sockets back into this same process —
 * on the tool that makes by far the most hops (two handshake calls on a turn
 * whose surface is not cached, one lazy `server/discover` on a cached turn that
 * calls a tool, versus one launch plus a poll per ~55 s of wait, per run).
 *
 * The stub origin here is deliberately `http://127.0.0.1:1`, a port nothing
 * listens on: a hop that escapes the seam does not silently succeed against a
 * live server, it throws ECONNREFUSED out of `execute`. So "the injected fetch
 * saw the launch and the poll" and "no hop escaped" are the same assertion.
 */

import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { isTurnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { START_RUN_CHAT_RESUME } from "@appstrate/core/start-run-client";
import { toolResultFailed, unwrapToolResult } from "@appstrate/ui/transcript/tool-result";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import { chatToolResponse } from "../../../../src/services/chat-messages/tool-response.ts";
import { openTurnLargeResults } from "../../../../src/services/chat-messages/large-results.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { modernMcpHandler } from "@appstrate/mcp-transport/testing";
import { MESSAGE, requestOf } from "./turn-fixture.ts";

/** Nothing listens here — see the file header. */
const ORIGIN = "http://127.0.0.1:1";
const MCP_URL = `${ORIGIN}/api/mcp/o/org_1`;
const RUN_ID = "run_seam_1";

interface RegisteredTool {
  name: string;
  parameters: { properties?: Record<string, unknown> };
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

/** Capture what an extension factory registers, without a real Pi session. */
function capturePi() {
  const tools: RegisteredTool[] = [];
  const pi = {
    registerTool: (tool: RegisteredTool) => tools.push(tool),
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

/**
 * One transport playing both servers the tool layer talks to: the platform MCP
 * endpoint (2026-07-28, advertising `start_run` plus `forwarded`) and
 * the run REST API. Every call it answers is a call that did NOT open a socket.
 */
function seamFetch(forwarded: string[] = []) {
  const seen: Array<{ method: string; url: string }> = [];
  /** JSON-RPC `method` of every MCP POST that reached this transport. */
  const rpc: string[] = [];
  /** `params` of every `tools/call` that reached this transport. */
  const toolCalls: unknown[] = [];
  /** The body of every run launch POST (`undefined` for a body-less agent launch). */
  const launches: unknown[] = [];
  /** The tool calls whose request was aborted while the stub held them. */
  const cancelled: string[] = [];
  const json = (body: unknown, extra?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...extra },
    });

  const tool = (descriptor: Record<string, unknown> & { name: string }) => ({
    descriptor: { inputSchema: { type: "object" as const }, ...descriptor },
    handler: async (_args: unknown, extra: { signal: AbortSignal }) => {
      if (descriptor.name === "held") {
        // Answers only once the request is cancelled: its signal is the one the client aborts.
        await new Promise((resolve) => extra.signal.addEventListener("abort", resolve));
        cancelled.push("held");
      }
      return { content: [{ type: "text" as const, text: "{}" }] };
    },
  });
  const mcp = modernMcpHandler({
    tools: [
      tool({
        name: "start_run",
        description: "Launch an Appstrate run and wait for completion.",
        inputSchema: {
          type: "object",
          properties: { kind: { type: "string" }, wait: { type: "integer" } },
        },
      }),
      ...forwarded.map((name) => tool({ name })),
    ],
  });

  const impl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = requestOf(input, init);
    const url = new URL(req.url);
    seen.push({ method: req.method, url: url.pathname + url.search });

    if (url.pathname.startsWith("/api/mcp/")) {
      const msg = (await req.clone().json()) as { method: string; params?: unknown };
      rpc.push(msg.method);
      if (msg.method === "tools/call") toolCalls.push(msg.params);
      return mcp(req);
    }

    // Launch POST, inline or agent.
    if (req.method === "POST" && url.pathname === "/api/runs/inline") {
      launches.push(await req.json());
      return json({ id: RUN_ID, packageId: "@inline/demo", status: "pending" });
    }
    if (req.method === "POST" && url.pathname.endsWith("/run")) {
      launches.push(await req.text().then((text) => (text ? JSON.parse(text) : undefined)));
      return json({ id: RUN_ID, packageId: "@acme/demo", status: "pending" });
    }
    // Poll GET — terminal on the first read.
    if (req.method === "GET" && url.pathname === `/api/runs/${RUN_ID}`) {
      return json({ id: RUN_ID, packageId: "@acme/demo", status: "success" });
    }
    // Produced-file read on the terminal step.
    if (req.method === "GET" && url.pathname === "/api/files") return json({ data: [] });

    return new Response(null, { status: 404 });
  }) as typeof fetch;

  return { fetch: impl, seen, rpc, toolCalls, launches, cancelled };
}

/** One turn's tool layer over `transport`. */
function buildTurn(
  transport: ReturnType<typeof seamFetch>,
  extra?: Pick<Parameters<typeof buildPlatformMcpTools>[0], "inlineRunModel">,
) {
  return buildPlatformMcpTools({
    largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
    ...extra,
    url: MCP_URL,
    headers: { authorization: "Bearer loopback", "x-org-id": "org_1" },
    organization: inertTurnSpaces([
      {
        id: "spc_1",
        name: "One",
        role: "owner",
        permissions: ["mcp:read", "mcp:invoke", "agents:run", "agents:write", "runs:read"],
      },
    ]),
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 10 * 60_000, stepCount: () => 0, runId: MESSAGE },
    fetch: transport.fetch,
  });
}

describe("buildPlatformMcpTools fetch seam", () => {
  it("routes the start_run launch AND poll through the injected fetch", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const startRun = tools.find((t) => t.name === "start_run");
      expect(startRun).toBeDefined();

      const result = await startRun!.execute("call_1", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_1",
      });

      // The run reached its terminal status, which is only reachable if BOTH
      // hops were answered by the stub — nothing listens on the origin.
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      expect(payload.id).toBe(RUN_ID);
      expect(payload.status).toBe("success");
      expect(result.content[1]!.text).toStartWith("[turn budget]");

      // And the seam saw them by name, so this fails on a silent re-route too.
      const seen = transport.seen;
      expect(seen).toContainEqual({ method: "POST", url: "/api/agents/@acme/demo/run" });
      expect(
        seen.some((h) => h.method === "GET" && h.url.startsWith(`/api/runs/${RUN_ID}?wait=`)),
      ).toBe(true);
    } finally {
      await built.close();
    }
  });

  it("offers the chat model `wait`, and returns right after the launch with 0", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const startRun = tools.find((t) => t.name === "start_run")!;
      expect(Object.keys(startRun.parameters.properties ?? {})).toEqual([
        "kind",
        "wait",
        "answer_to",
      ]);

      const result = await startRun.execute("call_1", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_1",
        wait: 0,
      });
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      expect(payload).toMatchObject({ id: RUN_ID, done: false });
      // Its next step opens the budget note, which no reader of the thread sees.
      expect(result.content[1]!.text).toStartWith(`${START_RUN_CHAT_RESUME}\n[turn budget]`);
      expect(result.content.slice(1).map(isTurnBudgetNoteBlock)).toEqual([true]);
      // The thread still reads the run off the result, as one still going.
      const response = chatToolResponse("start_run", result, false).response;
      expect(unwrapToolResult(response)).toEqual(payload);
      expect(toolResultFailed(response)).toBe(false);
      expect(transport.seen.some((h) => h.url.startsWith(`/api/runs/${RUN_ID}`))).toBe(false);
    } finally {
      await built.close();
    }
  });

  it("gives a refused launch no next step", async () => {
    const built = await buildTurn(seamFetch());

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const startRun = tools.find((t) => t.name === "start_run")!;
      for (const refused of [{ kind: "agent" }, { kind: "agent", wait: -1 }]) {
        const result = await startRun.execute("call_1", {
          ...refused,
          answer_to: "you",
          space_id: "spc_1",
        });
        expect(JSON.parse(result.content[0]!.text)).toHaveProperty("error");
        expect(result.content[1]!.text).toStartWith("[turn budget]");
      }
    } finally {
      await built.close();
    }
  });

  it("launches an inline run on the turn's model, and leaves an agent's alone", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport, {
      inlineRunModel: { modelId: "model_chat", generation: { reasoning_level: "high" } },
    });

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const startRun = tools.find((t) => t.name === "start_run")!;

      await startRun.execute("call_1", {
        kind: "inline",
        manifest: { display_name: "Demo" },
        prompt: "do it",
        answer_to: "you",
        space_id: "spc_1",
      });
      await startRun.execute("call_2", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_1",
      });

      expect(transport.launches[0]).toMatchObject({
        modelId: "model_chat",
        generation: { reasoning_level: "high" },
      });
      expect(transport.launches[1]).toBeUndefined();
    } finally {
      await built.close();
    }
  });

  it("connects in two hops, server/discover then tools/list, and opens no stream", async () => {
    const transport = seamFetch(["invoke_operation"]);
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const invoke = tools.find((t) => t.name === "invoke_operation")!;
      await invoke.execute("call_1", { operation_id: "listAgents" });

      expect(transport.rpc).toEqual(["server/discover", "tools/list", "tools/call"]);
      expect(transport.seen.filter((h) => h.method !== "POST")).toEqual([]);
      expect(transport.toolCalls).toMatchObject([
        { name: "invoke_operation", arguments: { operation_id: "listAgents" } },
      ]);
    } finally {
      await built.close();
    }
  });

  it("cancels a tool call in flight when its signal aborts", async () => {
    const transport = seamFetch(["held"]);
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const held = tools.find((t) => t.name === "held")!;
      const stop = new AbortController();
      const call = held.execute("call_1", {}, stop.signal);
      while (transport.toolCalls.length === 0) await new Promise((r) => setTimeout(r, 1));
      stop.abort(new Error("stopped"));
      await expect(call).rejects.toThrow();
      while (transport.cancelled.length === 0) await new Promise((r) => setTimeout(r, 1));
      expect(transport.cancelled).toEqual(["held"]);
    } finally {
      await built.close();
    }
  });
});
