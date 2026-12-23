// SPDX-License-Identifier: Apache-2.0

/**
 * MCP endpoint integration tests.
 *
 * The sidecar mounts `/mcp` and serves the tools of its provider: every local
 * runner's tools. These tests verify wire-format compliance and the guarantees the
 * MCP path enforces end-to-end.
 */

import { describe, it, expect, jest } from "bun:test";
import type { AppDeps } from "../app.ts";
import { createTestApp } from "./helpers/authed-app.ts";
import { MAX_MCP_ENVELOPE_SIZE } from "../helpers.ts";
import { McpHost } from "../mcp-host.ts";
import {
  createMcpHttpClient,
  wrapClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { mcpRpc, modernMcpInit } from "./helpers/mcp-rpc.ts";

/** A tool answering its own arguments as JSON text. */
const echoTool: AppstrateToolDefinition = {
  descriptor: { name: "echo", inputSchema: { type: "object" } },
  handler: async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }),
};

function makeDeps(overrides?: Partial<AppDeps>): AppDeps {
  return {
    config: { platformApiUrl: "http://mock:3000", runToken: "tok" },
    mcpToolsProvider: () => [echoTool],
    ...overrides,
  };
}

const rpc = mcpRpc;

describe("ALL /mcp — Host header validation (DNS-rebinding defence)", () => {
  // The sidecar runs the host-header check itself (port-tolerant)
  // because the SDK's built-in `allowedHosts` does an exact match
  // including the port. A sidecar on the platform's own host listens
  // on a *dynamic* port on `localhost`, so an exact-match list would
  // reject every legit call.

  function rawMcp(app: ReturnType<typeof createTestApp>, host: string | null) {
    const init = modernMcpInit({ method: "tools/list" });
    const headers = new Headers(init.headers);
    if (host === null) headers.delete("Host");
    else headers.set("Host", host);
    return app.request("/mcp", { ...init, headers });
  }

  it("accepts the docker bridge alias (sidecar:8080)", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "sidecar:8080");
    expect(res.status).toBe(200);
  });

  it("accepts localhost with a dynamic port", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "localhost:51123");
    expect(res.status).toBe(200);
  });

  it("accepts 127.0.0.1 with a dynamic port", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "127.0.0.1:62000");
    expect(res.status).toBe(200);
  });

  it("accepts portless hostnames (Hono test default)", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "localhost");
    expect(res.status).toBe(200);
  });

  it("rejects unknown hosts with 403 + JSON-RPC error envelope", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "evil.example.com:8080");
    expect(res.status).toBe(403);
    const body = (await res.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain("Invalid Host header");
    expect(body.error.message).toContain("evil.example.com");
  });

  it("rejects a Host header that matches the suffix only (e.g. notlocalhost)", async () => {
    const res = await rawMcp(createTestApp(makeDeps()), "notlocalhost:8080");
    expect(res.status).toBe(403);
  });

  it("rejects a missing Host header", async () => {
    // `app.request()` won't send a Host header unless we set one
    // explicitly. The validator must fail closed in that case.
    const res = await rawMcp(createTestApp(makeDeps()), null);
    expect(res.status).toBe(403);
  });
});

describe("POST /mcp — Origin header validation", () => {
  it("answers a request carrying any Origin 403, and runs no tool", async () => {
    let calls = 0;
    const counted: AppstrateToolDefinition = {
      ...echoTool,
      handler: async (args, extra) => {
        calls++;
        return echoTool.handler(args, extra);
      },
    };
    const app = createTestApp(makeDeps({ mcpToolsProvider: () => [counted] }));
    const call = { method: "tools/call", params: { name: "echo", arguments: {} } };
    for (const origin of ["https://app.test", "http://localhost", "null"]) {
      const res = await app.request("/mcp", modernMcpInit(call, { Origin: origin }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: expect.any(String) },
      });
    }
    expect(calls).toBe(0);
    expect((await app.request("/mcp", modernMcpInit(call))).status).toBe(200);
    expect(calls).toBe(1);
  });
});

describe("POST /mcp — protocol era", () => {
  it("answers server/discover on 2026-07-28, advertising tools support", async () => {
    const app = createTestApp(makeDeps());
    const res = await rpc(app, { method: "server/discover" });
    expect(res.status).toBe(200);
    const result = res.json.result as {
      supportedVersions: string[];
      capabilities: { tools?: unknown };
      _meta: Record<string, unknown>;
    };
    expect(result.supportedVersions).toEqual(["2026-07-28"]);
    expect(result.capabilities.tools).toBeDefined();
    expect(result._meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
      name: "appstrate-sidecar",
    });
  });

  it("refuses a 2025 initialize handshake: its one client speaks 2026-07-28", async () => {
    const app = createTestApp(makeDeps());
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { result?: unknown; error?: { code: number } };
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32022);
  });
});

describe("POST /mcp — tools/list", () => {
  it("advertises the tools of its provider", async () => {
    const app = createTestApp(makeDeps());
    const res = await rpc(app, { method: "tools/list" });
    expect(res.status).toBe(200);
    const result = res.json.result as { tools: Array<{ name: string }> };
    expect(result.tools.map((t) => t.name)).toEqual(["echo"]);
  });

  // A 500 fails the run's tool listing: it never runs without the tools it was given.
  it("fails, rather than serving no tools, when a descriptor is malformed", async () => {
    const malformed: AppstrateToolDefinition = {
      ...echoTool,
      descriptor: { name: "not a valid name!", inputSchema: { type: "object" } },
    };
    const app = createTestApp(makeDeps({ mcpToolsProvider: () => [echoTool, malformed] }));
    const res = await app.request("/mcp", modernMcpInit({ method: "tools/list" }));
    expect(res.status).toBe(500);
  });
});

describe("POST /mcp — answer format", () => {
  it("answers JSON when the tool sends nothing before its result", async () => {
    const app = createTestApp(makeDeps());
    const res = await app.request(
      "/mcp",
      modernMcpInit({ method: "tools/call", params: { name: "echo", arguments: {} } }),
    );
    expect(res.headers.get("content-type")).toStartWith("application/json");
    expect(((await res.json()) as { id: number }).id).toBe(1);
  });
});

describe("/mcp — methods other than POST", () => {
  for (const method of ["GET", "DELETE"]) {
    it(`refuses ${method} with 405: a stateless 2026-07-28 server has no stream and no session`, async () => {
      const app = createTestApp(makeDeps());
      const res = await app.request("/mcp", {
        method,
        headers: { Accept: "text/event-stream", Host: "localhost" },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    });
  }
});

describe("/mcp — progress relay over SSE, end to end", () => {
  it("delivers an upstream's progress to a client that asked for it, throttled", async () => {
    // Fake timers hold every macrotask: the in-process hops settle on microtasks.
    const settle = async () => {
      for (let i = 0; i < 50; i++) await Promise.resolve();
    };
    // Upstream integration: reports progress under whatever token it receives.
    const upstream = await createInProcessPair([
      {
        descriptor: { name: "long", inputSchema: { type: "object" } },
        handler: async (_args, extra) => {
          const progressToken = extra._meta?.progressToken;
          if (progressToken !== undefined) {
            const report = (progress: number) =>
              extra.sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress, message: `step ${progress}` },
              });
            await report(1);
            await report(2);
            await report(3);
            await settle();
            jest.advanceTimersByTime(1000);
            // Still inside the window when the call answers: never relayed.
            await report(4);
            await settle();
          }
          return { content: [{ type: "text", text: "done" }] };
        },
      },
    ]);
    const host = new McpHost();
    await host.register({
      connection: { label: "work", accountId: null },
      integrationId: "up",
      namespace: "up",
      client: wrapClient(upstream.client, { close: () => Promise.resolve() }),
    });
    const app = createTestApp({
      ...makeDeps(),
      mcpToolsProvider: () => host.buildTools(),
    });
    // The platform's HTTP client, routed into the in-process app.
    const client = await createMcpHttpClient("http://localhost/mcp", {
      era: "modern",
      fetch: ((input: URL | Request | string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("Host", "localhost");
        return app.request(new URL(String(input)).pathname, { ...init, headers });
      }) as typeof fetch,
    });
    try {
      const received: unknown[] = [];
      jest.useFakeTimers();
      const result = await client.callTool(
        { name: "up__long" },
        { onProgress: (p) => received.push(p) },
      );
      expect(result.content).toEqual([{ type: "text", text: "done" }]);
      // The first at once, the latest of the window when it ends.
      expect(received).toEqual([
        { progress: 1, message: "step 1" },
        { progress: 3, message: "step 3" },
      ]);
    } finally {
      jest.useRealTimers();
      await client.close();
      await upstream.close();
    }
  });
});

describe("POST /mcp — protocol errors", () => {
  it("returns -32601 MethodNotFound for unsupported methods", async () => {
    const app = createTestApp(makeDeps());
    const res = await rpc(app, { method: "sampling/createMessage" });
    expect(res.status).toBe(404);
    const error = res.json.error as { code: number };
    expect(error.code).toBe(-32601);
  });

  it("rejects unknown tool names with InvalidParams (spec-canonical -32602)", async () => {
    const app = createTestApp(makeDeps());
    const res = await rpc(app, {
      method: "tools/call",
      params: { name: "totally-not-a-tool" },
    });
    const error = res.json.error as { code: number; message: string };
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("totally-not-a-tool");
  });
});

describe("POST /mcp — per-request transport (stateless mode)", () => {
  // Regression: the SDK's WebStandardStreamableHTTPServerTransport
  // throws "Stateless transport cannot be reused across requests" on
  // the second invocation when constructed with
  // `sessionIdGenerator: undefined`. A previous implementation built the
  // transport once at mount time and shared it across requests, capping
  // a run at exactly one MCP call per sidecar lifetime. These two
  // tests would have caught that bug — they exercise the simplest
  // (`tools/list`) and the most common (`tools/call`) JSON-RPC
  // exchanges back-to-back on the same Hono app.

  it("handles two consecutive tools/list calls on the same app", async () => {
    const app = createTestApp(makeDeps());

    const first = await rpc(app, { method: "tools/list" });
    expect(first.status).toBe(200);
    const firstResult = first.json.result as { tools: Array<{ name: string }> };
    expect(firstResult.tools.map((t) => t.name)).toEqual(["echo"]);

    const second = await rpc(app, { method: "tools/list" });
    expect(second.status).toBe(200);
    expect(second.json.error).toBeUndefined();
    const secondResult = second.json.result as { tools: Array<{ name: string }> };
    expect(secondResult.tools.map((t) => t.name)).toEqual(["echo"]);
  });

  it("handles two consecutive tools/call invocations on the same app", async () => {
    const app = createTestApp(makeDeps());

    for (let call = 0; call < 2; call++) {
      const res = await rpc(app, {
        method: "tools/call",
        params: { name: "echo", arguments: { call } },
      });
      expect(res.status).toBe(200);
      expect(res.json.error).toBeUndefined();
      const result = res.json.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(result.isError).toBeUndefined();
      expect(result.content[0]!.text).toBe(JSON.stringify({ call }));
    }
  });
});

describe("POST /mcp — request body size cap", () => {
  // Regression: the SDK's WebStandardStreamableHTTPServerTransport
  // calls `await req.json()` on POST without any size limit. From the
  // sidecar's threat model, every peer on the run network is untrusted,
  // so a runaway caller could OOM the sidecar with a multi-GB JSON-RPC
  // envelope.

  it("rejects requests whose declared Content-Length exceeds the cap", async () => {
    const app = createTestApp(makeDeps());
    // We don't send the actual oversize body — the declared length
    // alone must be sufficient to reject.
    const res = await app.request(
      "/mcp",
      modernMcpInit(
        { method: "tools/list" },
        { "Content-Length": String(MAX_MCP_ENVELOPE_SIZE + 1) },
      ),
    );
    expect(res.status).toBe(413);
    const json = (await res.json()) as {
      error: {
        message: string;
        data?: {
          reason?: string;
          scope?: string;
          limit?: number;
          actual?: number;
          envVar?: string;
          hint?: string;
        };
      };
    };
    expect(json.error.message).toContain("exceeds");
    // Structured error payload — a caller can act on these fields without
    // parsing the prose `message`.
    expect(json.error.data?.reason).toBe("PAYLOAD_TOO_LARGE");
    expect(json.error.data?.scope).toBe("mcp_envelope");
    expect(json.error.data?.limit).toBe(MAX_MCP_ENVELOPE_SIZE);
    expect(json.error.data?.actual).toBe(MAX_MCP_ENVELOPE_SIZE + 1);
    expect(json.error.data?.envVar).toBe("SIDECAR_MAX_MCP_ENVELOPE_BYTES");
    expect(json.error.data?.hint).toContain("SIDECAR_MAX_MCP_ENVELOPE_BYTES");
  });

  it("rejects requests whose streamed body exceeds the cap", async () => {
    const app = createTestApp(makeDeps());
    // Build an oversized body without a declared Content-Length so the
    // streaming path is exercised. Pad just past the envelope cap.
    const giant = "x".repeat(MAX_MCP_ENVELOPE_SIZE + 1024);
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: { padding: giant } },
    });
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
      },
      body,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as {
      error: { data?: { scope?: string; limit?: number } };
    };
    expect(json.error.data?.scope).toBe("mcp_envelope");
    expect(json.error.data?.limit).toBe(MAX_MCP_ENVELOPE_SIZE);
  });

  it("accepts a small request just under the cap", async () => {
    const app = createTestApp(makeDeps());
    const res = await rpc(app, { method: "tools/list" });
    expect(res.status).toBe(200);
    expect(res.json.error).toBeUndefined();
  });
});
