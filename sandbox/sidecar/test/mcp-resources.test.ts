// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the sidecar's `/mcp` resource surface: `resources/list` + `resources/read`, backed by
 * the run-scoped blob store a runner's spilled results land in (`McpHost`'s output budget), and
 * by the runner resources a hosted tool link stands for.
 */

import { wrapClient } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { McpHost } from "../mcp-host.ts";
import { describe, it, expect } from "bun:test";
import { buildSidecarRuntimeDeps, type AppDeps } from "../app.ts";
import { createTestApp } from "./helpers/authed-app.ts";
import { mcpRpc } from "./helpers/mcp-rpc.ts";

function makeDeps(): AppDeps {
  return {
    config: { platformApiUrl: "http://localhost:3000", runToken: "test-token" },
    runId: "run-test",
  };
}

/**
 * The `/mcp` app over one runner, `test`, whose `echo` tool answers `text`, hosted under the run's
 * output budget: the SAME blob store backs the outer server's `resources/read`, so a result the
 * budget spilled resolves there.
 */
async function makeResourcesApp(text = "ok") {
  const deps = makeDeps();
  const runtime = buildSidecarRuntimeDeps(deps);
  const host = new McpHost({ outputBudget: runtime });
  const pair = await createInProcessPair([
    {
      descriptor: { name: "echo", inputSchema: { type: "object" } },
      handler: async () => ({ content: [{ type: "text", text }] }),
    },
  ]);
  await host.register({
    integrationId: "@test/integ",
    namespace: "test",
    client: wrapClient(pair.client, { close: () => pair.close() }),
  });
  return createTestApp({
    ...deps,
    blobStore: runtime.blobStore,
    mcpToolsProvider: () => host.buildTools(),
  });
}

const rpc = mcpRpc;

describe("POST /mcp — resources/list + resources/read", () => {
  it("reads a hosted tool link on the connection which emitted it, including later refusals", async () => {
    const deps = makeDeps();
    const runtime = buildSidecarRuntimeDeps(deps);
    const host = new McpHost({ outputBudget: runtime });
    const shared = "records://service/42";
    let firstActive = true;
    const upstreams = await Promise.all(
      ["first", "second"].map(async (namespace) => {
        const pair = await createInProcessPair(
          [
            {
              descriptor: { name: "link", inputSchema: { type: "object" } },
              handler: async () => ({
                content: [{ type: "resource_link", name: "record.txt", uri: shared }],
              }),
            },
          ],
          {
            resources: {
              list: () => [],
              read: async (uri) => {
                if (namespace === "first" && !firstActive) throw new Error("access revoked");
                return { contents: [{ uri, text: namespace }] };
              },
            },
          },
        );
        return { namespace, pair };
      }),
    );
    try {
      for (const { namespace, pair } of upstreams) {
        await host.register({
          integrationId: namespace,
          namespace,
          client: wrapClient(pair.client, { close: async () => {} }),
        });
      }
      const app = createTestApp({
        ...deps,
        blobStore: runtime.blobStore,
        mcpToolsProvider: () => host.buildTools(),
      });
      const handles = [];
      for (const { namespace } of upstreams) {
        const { json } = await rpc(app, {
          method: "tools/call",
          params: { name: `${namespace}__link`, arguments: {} },
        });
        const uri = (json.result as { content: { uri: string }[] }).content[0]!.uri;
        expect(uri).toStartWith("appstrate://tool-output/run-test/");
        const read = await rpc(app, { method: "resources/read", params: { uri } });
        expect(read.json.result).toMatchObject({ contents: [{ uri, text: namespace }] });
        handles.push(uri);
      }
      expect(handles[0]).not.toBe(handles[1]);
      firstActive = false;
      const denied = await rpc(app, { method: "resources/read", params: { uri: handles[0] } });
      expect(denied.json.error).toBeDefined();
    } finally {
      for (const { pair } of upstreams) await pair.close();
    }
  });

  it("returns an empty resources/list initially", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, { method: "resources/list" });
    const result = res.json.result as { resources: unknown[] };
    expect(result.resources).toEqual([]);
  });

  it("reads a spilled runner result back as text", async () => {
    const big = JSON.stringify({ x: "y".repeat(40 * 1024) });
    const app = await makeResourcesApp(big);
    const callRes = await rpc(app, {
      method: "tools/call",
      params: { name: "test__echo", arguments: {} },
    });
    const callResult = callRes.json.result as { content: Array<{ type: string; uri: string }> };
    const link = callResult.content.find((block) => block.type === "resource_link")!;
    expect(link.uri).toMatch(/^appstrate:\/\/tool-output\/run-test\//);

    const readRes = await rpc(app, { method: "resources/read", params: { uri: link.uri } });
    const readResult = readRes.json.result as {
      contents: Array<{ uri: string; mimeType: string; text?: string; blob?: string }>;
    };
    expect(readResult.contents).toEqual([
      { uri: link.uri, mimeType: "application/json", text: big },
    ]);
  });

  // The provider throws ResourceNotFound (-32002); the 2026-07-28 wire carries it as -32602.
  it("rejects reads for unknown URIs with ResourceNotFound", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "appstrate://tool-output/run-test/01HZX0Q3ABCDEFGHJKMNPQRSTV" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32602);
    expect(res.json.error!.message).toMatch(/Resource not found/);
  });

  it("rejects reads for cross-run URIs (security invariant)", async () => {
    const app = await makeResourcesApp(); // runId = run-test
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "appstrate://tool-output/run-other/01HZX0Q3ABCDEFGHJKMNPQRSTV" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32602);
  });

  it("rejects reads for malformed URIs", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "file:///etc/passwd" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32602);
  });
});
