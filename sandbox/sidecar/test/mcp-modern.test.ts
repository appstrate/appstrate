// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's `/mcp` on MCP 2026-07-28, through a real HTTP listener and the platform's own
 * client (`createMcpHttpClient`): a modern client lists and calls the host's tools, and a caller
 * that closes its request aborts the call down to the upstream server, which runs it once and is
 * told to stop. The refusal of a 2025 request is covered by `mcp.test.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  createMcpHttpClient,
  wrapClient,
  type AppstrateToolDefinition,
} from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { SIDECAR_AUTH_HEADER } from "@appstrate/core/sidecar-types";
import { createApp } from "../app.ts";
import { McpHost } from "../mcp-host.ts";
import { modernMcpInit } from "./helpers/mcp-rpc.ts";

const TOKEN = "mcp-modern-test-token";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One upstream tool that counts its runs and waits until its call is aborted. */
async function hostWithBlockingTool() {
  let runs = 0;
  let aborted = false;
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const tools: AppstrateToolDefinition[] = [
    {
      descriptor: { name: "wait", description: "waits", inputSchema: { type: "object" } },
      handler: async (_args, extra) => {
        runs++;
        started();
        await new Promise<void>((resolve) => {
          if (extra.signal.aborted) return resolve();
          extra.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        aborted = extra.signal.aborted;
        return { content: [{ type: "text", text: "late" }] };
      },
    },
    {
      descriptor: { name: "echo", description: "echoes", inputSchema: { type: "object" } },
      handler: async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }),
    },
  ];
  const pair = await createInProcessPair(tools);
  cleanups.push(() => pair.close());
  const host = new McpHost();
  await host.register({
    integrationId: "@e2e/blocking",
    namespace: "blocking",
    connection: { label: "default", accountId: null },
    client: wrapClient(pair.client, { close: () => Promise.resolve() }),
  });
  return { host, running, state: () => ({ runs, aborted }) };
}

async function serve(host: McpHost, idleTimeout?: number): Promise<string> {
  const app = createApp({
    config: { platformApiUrl: "http://mock:3000", runToken: "rt", sidecarAuthToken: TOKEN },
    mcpToolsProvider: () => host.buildTools(),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
    ...(idleTimeout !== undefined ? { idleTimeout } : {}),
  });
  cleanups.push(() => server.stop(true));
  return `http://localhost:${server.port}/mcp`;
}

describe("sidecar /mcp — 2026-07-28", () => {
  it("serves a modern client: tools listed and called under their namespace", async () => {
    const { host } = await hostWithBlockingTool();
    const client = await createMcpHttpClient(await serve(host), {
      era: "modern",
      extraHeaders: { [SIDECAR_AUTH_HEADER]: TOKEN },
    });
    cleanups.push(() => client.close());
    expect(client.getProtocol()).toEqual({ era: "modern", version: "2026-07-28" });
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual(["blocking__echo", "blocking__wait"]);
    const result = await client.callTool({ name: "blocking__echo", arguments: { a: 1 } });
    expect(result.content).toEqual([{ type: "text", text: '{"a":1}' }]);
  });

  it("a closed request aborts the upstream call: it ran once and saw the abort, the caller gets an error", async () => {
    const { host, running, state } = await hostWithBlockingTool();
    const client = await createMcpHttpClient(await serve(host), {
      era: "modern",
      extraHeaders: { [SIDECAR_AUTH_HEADER]: TOKEN },
    });
    cleanups.push(() => client.close());
    const controller = new AbortController();
    const call = client
      .callTool({ name: "blocking__wait", arguments: {} }, { signal: controller.signal })
      .then(
        () => "answered",
        () => "rejected",
      );
    await running;
    controller.abort();
    expect(await call).toBe("rejected");
    for (let i = 0; i < 100 && !state().aborted; i++) await Bun.sleep(10);
    // Give a retry, were there one, the time to reach the upstream.
    await Bun.sleep(200);
    expect(state()).toEqual({ runs: 1, aborted: true });
  });

  it("a call silent past the server's idle timeout is answered, never cut", async () => {
    const silentMs = 7_000;
    let aborted = false;
    const pair = await createInProcessPair([
      {
        descriptor: { name: "slow", description: "slow", inputSchema: { type: "object" } },
        handler: async (_args, extra) => {
          extra.signal.addEventListener("abort", () => (aborted = true), { once: true });
          await Bun.sleep(silentMs);
          return { content: [{ type: "text", text: "done" }] };
        },
      },
    ]);
    cleanups.push(() => pair.close());
    const host = new McpHost();
    await host.register({
      integrationId: "@e2e/slow",
      namespace: "slow",
      connection: { label: "default", accountId: null },
      client: wrapClient(pair.client, { close: () => Promise.resolve() }),
    });
    // 1 s of idle closes a silent request within Bun's 4 s sweep, long before the call ends:
    // nothing flows until the tool returns. Raw fetch: an SDK client would hide a cut behind its
    // own retry.
    const res = await fetch(
      await serve(host, 1),
      modernMcpInit(
        { method: "tools/call", params: { name: "slow__slow", arguments: {} } },
        { [SIDECAR_AUTH_HEADER]: TOKEN },
      ),
    );
    expect(await res.text()).toContain('"text":"done"');
    expect(aborted).toBe(false);
  }, 30_000);

  it("refuses a modern request without the sidecar token", async () => {
    const { host } = await hostWithBlockingTool();
    await expect(createMcpHttpClient(await serve(host), { era: "modern" })).rejects.toThrow();
  });
});
