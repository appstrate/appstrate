// SPDX-License-Identifier: Apache-2.0

/**
 * `BuildPlatformMcpToolsOptions.fetch` — the seam that keeps the tool layer's
 * platform hops IN-PROCESS.
 *
 * The MCP handshake has always ridden it. `run_and_wait` did not: its ctx took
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
import { buildPlatformMcpTools } from "../src/pi-chat/mcp-tools.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { discoverResult, modernResult } from "./modern-mcp-wire.ts";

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
 * endpoint (2026-07-28, advertising `run_and_wait` plus `forwarded`) and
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

  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    seen.push({ method: req.method, url: url.pathname + url.search });

    if (url.pathname.startsWith("/api/mcp/")) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const msg = (await req.json()) as { id?: unknown; method?: string; params?: unknown };
      rpc.push(msg.method ?? "");
      // Notifications carry no id and expect no body.
      if (!("id" in msg) || msg.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: Record<string, unknown>) =>
        json({ jsonrpc: "2.0", id: msg.id, result: modernResult(msg.method, result) });
      if (msg.method === "server/discover") {
        return reply(discoverResult({ capabilities: { tools: {} } }));
      }
      if (msg.method === "tools/list") {
        return reply({
          tools: [
            {
              name: "run_and_wait",
              description: "Launch an Appstrate run and wait for completion.",
              inputSchema: {
                type: "object",
                properties: { kind: { type: "string" }, wait: { type: "integer" } },
              },
            },
            ...forwarded.map((name) => ({ name, inputSchema: { type: "object" } })),
          ],
        });
      }
      if (msg.method === "tools/call") {
        toolCalls.push(msg.params);
        if ((msg.params as { name?: string }).name === "held") {
          // Answers only once the request is cancelled: its signal is the one the client aborts.
          await new Promise((resolve) => req.signal.addEventListener("abort", resolve));
          cancelled.push("held");
        }
        return reply({ content: [{ type: "text", text: "{}" }] });
      }
      return reply({});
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
    writeChunk: () => {},
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 10 * 60_000, stepCount: () => 0 },
    fetch: transport.fetch,
  });
}

describe("buildPlatformMcpTools fetch seam", () => {
  it("routes the run_and_wait launch AND poll through the injected fetch", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const runAndWait = tools.find((t) => t.name === "run_and_wait");
      expect(runAndWait).toBeDefined();

      const result = await runAndWait!.execute("call_1", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        space_id: "spc_1",
      });

      // The run reached its terminal status, which is only reachable if BOTH
      // hops were answered by the stub — nothing listens on the origin.
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      expect(payload.id).toBe(RUN_ID);
      expect(payload.status).toBe("success");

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

  it("offers the chat model no `wait` and refuses one without launching", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport);

    try {
      const { pi, tools } = capturePi();
      for (const factory of built.extensionFactories) factory(pi);
      const runAndWait = tools.find((t) => t.name === "run_and_wait")!;
      // The turn's deadline bounds the chat's wait: the platform's `wait` is dropped.
      expect(Object.keys(runAndWait.parameters.properties ?? {})).toEqual(["kind"]);

      const result = await runAndWait.execute("call_1", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        space_id: "spc_1",
        wait: 600,
      });
      const payload = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
      expect(payload).toMatchObject({ code: "unknown_argument", arguments: ["wait"] });
      expect(transport.seen.some((h) => h.method === "POST" && h.url.includes("/run"))).toBe(false);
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
      const runAndWait = tools.find((t) => t.name === "run_and_wait")!;

      await runAndWait.execute("call_1", {
        kind: "inline",
        manifest: { display_name: "Demo" },
        prompt: "do it",
        space_id: "spc_1",
      });
      await runAndWait.execute("call_2", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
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
