// SPDX-License-Identifier: Apache-2.0

/**
 * The platform hops of a message's tools stay IN-PROCESS: the MCP handshake and calls, and the
 * launch and polls of `start_run`, all ride the injected `fetch`.
 *
 * The stub origin is `http://127.0.0.1:1`, a port nothing listens on: a hop that escapes the seam
 * throws ECONNREFUSED out of `execute` instead of reaching a live server.
 */

import { describe, expect, it, mock, spyOn } from "bun:test";
import { isTurnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { START_RUN_CHAT_RESUME } from "@appstrate/core/start-run-client";
import { toolResultFailed, unwrapToolResult } from "@appstrate/ui/transcript/tool-result";
import { chatToolResponse } from "../../../../src/services/chat-messages/tool-response.ts";
import * as toolSources from "../../../../src/services/run-loop/tool-sources/index.ts";
import type { RunToolSources } from "../../../../src/services/run-loop/tool-sources/index.ts";
import type { TurnSpaces } from "../../../../src/services/chat-messages/turn-spaces.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { modernMcpHandler } from "@appstrate/mcp-transport/testing";
import { heldTools } from "./held-tools.ts";
import { platformToolsOf } from "./pi-turn.ts";
import { MESSAGE, requestOf } from "./turn-fixture.ts";

/** Nothing listens here — see the file header. */
const ORIGIN = "http://127.0.0.1:1";
const MCP_URL = `${ORIGIN}/api/mcp/o/org_1`;
const RUN_ID = "run_seam_1";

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
      if (descriptor.name === "get_me") {
        // Answers only once the request is cancelled: its signal is the one the client aborts.
        await new Promise((resolve) => extra.signal.addEventListener("abort", resolve));
        cancelled.push("get_me");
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
const buildTurn = (
  transport: ReturnType<typeof seamFetch>,
  extra?: Pick<Parameters<typeof platformToolsOf>[0], "inlineRunModel" | "surfaceKey" | "host"> &
    Partial<Pick<TurnSpaces, "requireInFlight" | "touch">>,
) => {
  const { requireInFlight, touch, ...options } = extra ?? {};
  return platformToolsOf({
    ...options,
    url: MCP_URL,
    headers: { authorization: "Bearer loopback", "x-org-id": "org_1" },
    organization: {
      ...inertTurnSpaces([
        {
          id: "spc_1",
          name: "One",
          role: "owner",
          permissions: ["mcp:read", "mcp:invoke", "agents:run", "agents:write", "runs:read"],
        },
      ]),
      ...(requireInFlight ? { requireInFlight } : {}),
      ...(touch ? { touch } : {}),
    },
    fetch: transport.fetch,
  });
};

describe("the transport of a message's tools", () => {
  it("routes the start_run launch AND poll through the injected fetch", async () => {
    const transport = seamFetch();
    const built = await buildTurn(transport);

    try {
      const startRun = built.tool("start_run");
      expect(startRun).toBeDefined();

      const result = await startRun.execute("call_1", {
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
      const startRun = built.tool("start_run");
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
      const response = chatToolResponse(result, false).response;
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
      const startRun = built.tool("start_run");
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
      const startRun = built.tool("start_run");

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
      const invoke = built.tool("invoke_operation");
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
    const transport = seamFetch(["get_me"]);
    const built = await buildTurn(transport);

    try {
      const held = built.tool("get_me");
      const stop = new AbortController();
      const call = held.execute("call_1", {}, stop.signal);
      while (transport.toolCalls.length === 0) await new Promise((r) => setTimeout(r, 1));
      stop.abort(new Error("stopped"));
      await expect(call).rejects.toThrow();
      while (transport.cancelled.length === 0) await new Promise((r) => setTimeout(r, 1));
      expect(transport.cancelled).toEqual(["get_me"]);
    } finally {
      await built.close();
    }
  });

  it("closes the sources it opened when something fails after them", async () => {
    const closed = mock(async () => {});
    const open = spyOn(toolSources, "openRunToolSources").mockResolvedValue({
      get announced(): never {
        throw new Error("failed after opening");
      },
      close: closed,
    } as unknown as RunToolSources);
    try {
      await buildTurn(seamFetch()).then(
        () => expect.unreachable(),
        (error: Error) => expect(error.message).toBe("failed after opening"),
      );
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
  });

  /** A forwarded tool, the two run tools, and the read of a resource. */
  const EACH_KIND_OF_CALL = [
    ["invoke_operation", { operation_id: "listAgents" }],
    [
      "start_run",
      { kind: "agent", scope: "@acme", name: "demo", answer_to: "you", space_id: "spc_1" },
    ],
    ["continue_run", { agent: "demo", answer_to: "you" }],
    ["read_resource", { uri: "skill://spc_1/acme/demo/demo/SKILL.md" }],
  ] as const;

  it("sends nothing for a message whose run is over, not even the connection of a cached surface", async () => {
    const surfaceKey = `over:${crypto.randomUUID()}`;
    await (await buildTurn(seamFetch(["invoke_operation"]), { surfaceKey })).close();
    const transport = seamFetch(["invoke_operation"]);
    const asked: string[] = [];
    const touched: string[] = [];
    const { host } = await heldTools();
    const built = await buildTurn(transport, {
      surfaceKey,
      host: { ...host, id: MESSAGE },
      touch: async (spaceId) => void touched.push(spaceId),
      requireInFlight: async (runId) => {
        asked.push(runId);
        throw new Error("the run is over");
      },
    });

    try {
      for (const [name, args] of EACH_KIND_OF_CALL) {
        await expect(built.tool(name).execute("call_1", args)).rejects.toThrow("the run is over");
      }
      expect(asked).toEqual(EACH_KIND_OF_CALL.map(() => MESSAGE));
      expect(touched).toEqual([]);
      expect(transport.seen).toEqual([]);
    } finally {
      await built.close();
    }
  });

  it("lets go of a call aborted while its run is still being checked, and sends nothing", async () => {
    const surfaceKey = `checked:${crypto.randomUUID()}`;
    await (await buildTurn(seamFetch(["invoke_operation"]), { surfaceKey })).close();
    const transport = seamFetch(["invoke_operation"]);
    const built = await buildTurn(transport, {
      surfaceKey,
      requireInFlight: () => new Promise<never>(() => {}),
    });

    try {
      for (const [name, args] of EACH_KIND_OF_CALL) {
        const stop = new AbortController();
        const call = built.tool(name).execute("call_1", args, stop.signal);
        stop.abort(new Error("stopped"));
        // Awaited outside `expect`, which would hold the test's own timeout back.
        expect(await call.catch((error: unknown) => error)).toMatchObject({ message: "stopped" });
      }
      expect(transport.seen).toEqual([]);
    } finally {
      await built.close();
    }
  });
});
