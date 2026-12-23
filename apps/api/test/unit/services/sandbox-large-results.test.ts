// SPDX-License-Identifier: Apache-2.0

/**
 * A large result of a local integration, from its server to what the model reads: a server
 * process, the sidecar's `McpHost` and `/mcp`, the platform's session, then each run's finisher.
 * The sidecar keeps nothing back, so what a run's budget does not show it finds as a file.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { connectMcpClient, SubprocessTransport } from "@appstrate/mcp-transport";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { largeResultFinisher } from "@appstrate/runner-pi/read-resource-tool";
import { createLargeResultStore } from "@appstrate/runner-pi/large-result";
import { createApp } from "../../../../../sandbox/sidecar/app.ts";
import { McpHost } from "../../../../../sandbox/sidecar/mcp-host.ts";
import { memoryWorkspace } from "../../../../../packages/runner-pi/test/memory-workspace.ts";
import type { AppstrateRunPlan } from "../../../src/services/run-launcher/types.ts";
import {
  openSandboxSession,
  type SandboxSession,
} from "../../../src/services/run-loop/sandbox-session.ts";
import { defaultTestAgentResources } from "../../helpers/run-resources.ts";

const ID = "@acme/files";
const RUN_ID = "run_large_results";

/** A stdio MCP server whose `read` answers `size` characters, and whose `link` answers a link. */
const SERVER = `
const tool = (name) => ({ name, inputSchema: { type: "object" } });
const answer = async ({ method, params }) => {
  if (method === "initialize")
    return { protocolVersion: params.protocolVersion, serverInfo: { name: "files", version: "1" }, capabilities: { tools: {}, resources: {} } };
  if (method === "tools/list") return { tools: [tool("read"), tool("link")] };
  if (method === "resources/read") return { contents: [{ uri: params.uri, text: "linked " + params.uri }] };
  if (method !== "tools/call") return undefined;
  const { size, uri, afterMs } = params.arguments ?? {};
  if (afterMs) await Bun.sleep(afterMs);
  return { content: [uri ? { type: "resource_link", uri, name: "record" } : { type: "text", text: "x".repeat(size) }] };
};
for await (const line of console) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  void answer(message).then((result) => {
    const body = result ? { result } : { error: { code: -32601, message: "no such method" } };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }) + "\\n");
  });
}`;

let session: SandboxSession;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
  const host = new McpHost();
  await host.register({
    integrationId: ID,
    namespace: "files",
    client: await connectMcpClient(
      new SubprocessTransport({ command: process.execPath, args: ["-e", SERVER] }),
    ),
  });
  cleanups.push(() => host.dispose());
  const backend = {
    async startSandbox(spec) {
      const app = createApp({
        config: {
          platformApiUrl: "http://platform.invalid",
          runToken: spec.sidecar.runToken,
          sidecarAuthToken: spec.sidecar.sidecarAuthToken!,
        },
        mcpToolsProvider: () => host.buildTools(),
      });
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
      cleanups.push(() => server.stop(true));
      return { id: spec.id, controlUrl: `http://127.0.0.1:${server.port}` };
    },
    async stopSandbox() {},
  } as Partial<SandboxBackend> as SandboxBackend;
  const manifest = { name: ID, version: "1.0.0", type: "integration", source: { kind: "local" } };
  session = await openSandboxSession({
    runId: RUN_ID,
    plan: {
      bundle: {
        bundleFormatVersion: "1.0",
        root: `${ID}@1.0.0`,
        packages: new Map([
          [
            `${ID}@1.0.0`,
            { identity: `${ID}@1.0.0`, manifest, files: new Map(), integrity: "sha256-stub" },
          ],
        ]),
        integrity: "sha256-stub",
      } as unknown as AppstrateRunPlan["bundle"],
      runToken: "owner-token",
      timeout: 60,
      resources: defaultTestAgentResources(),
      llmConfig: { contextWindow: null, maxTokens: null } as AppstrateRunPlan["llmConfig"],
    },
    specs: [
      { integrationId: ID, namespace: "files", sourceKind: "local", manifest, spawnEnv: {} },
    ] as IntegrationSpawnSpec[],
    signal: new AbortController().signal,
    backend,
    connectDeadlineMs: 5_000,
    bootGraceMs: 0,
    health: { intervalMs: 60_000 },
  });
  cleanups.push(() => session.stop());
});

afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A run on the sandbox: its calls, each finished as its loop does, and the files it finds. */
function run(id: string) {
  const attached = session.attach({
    runToken: `${id}-token`,
    callTimeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  const store = createLargeResultStore({ maxBytesPerOwner: 1 << 27, maxTotalBytes: 1 << 27 });
  const port = memoryWorkspace();
  const budget = store.open({ kind: "run", orgId: "org", spaceId: "spc", id });
  budget.tokenBudget.startTurn(900_000, 64_000);
  const finish = largeResultFinisher(budget, { workspace: { port } });
  let calls = 0;
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await attached.callTool(
      { name: `files__${tool}`, arguments: args },
      AbortSignal.timeout(10_000),
    );
    const { content } = await finish(result, { toolCallId: `call${calls++}`, integrationId: ID });
    return content.map((block) => (block.type === "text" ? block.text : block.type)).join("\n");
  };
  return { call, files: () => [...port.files.values()].map((b) => new TextDecoder().decode(b)) };
}

describe("a local integration's large result", () => {
  it("of a run alone lands whole in a file the model is pointed to", async () => {
    const alone = run("alone");
    expect(await alone.call("read", { size: 40_000 })).toContain("resources/call0-");
    expect(alone.files()).toEqual(["x".repeat(40_000)]);
  });

  it("stays readable in the parent once its children have read 200 000 tokens", async () => {
    const children = [run("child_a"), run("child_b")];
    // 28 000 characters: 8 000 estimated tokens, the most one result shows inline.
    for (let i = 0; i < 26; i++) {
      await children[i % 2]!.call("read", { size: 28_000 });
    }
    const parent = run("parent");
    expect(await parent.call("read", { size: 28_000 })).toBe("x".repeat(28_000));
    // What each child's turn may take is spent: its later results are files, never lost.
    expect(await children[0]!.call("read", { size: 28_000 })).toContain("resources/");
    expect(children[0]!.files().at(-1)).toBe("x".repeat(28_000));
  });

  it("linking to a resource brings it along", async () => {
    const reader = run("reader");
    expect(await reader.call("link", { uri: "records://42" })).toContain("resources/call0-");
    expect(reader.files()).toEqual(["linked records://42"]);
  });

  it("over what a server may answer fails that call alone, with a reason", async () => {
    const heavy = run("heavy");
    const beside = heavy.call("read", { size: 5, afterMs: 200 });
    await expect(heavy.call("read", { size: 3 << 20 })).rejects.toThrow(
      "exceeds the 1048576-byte message cap",
    );
    expect(await beside).toBe("xxxxx");
    expect(await heavy.call("read", { size: 3 })).toBe("xxx");
    expect(session.lostError()).toBeNull();
  });
});
