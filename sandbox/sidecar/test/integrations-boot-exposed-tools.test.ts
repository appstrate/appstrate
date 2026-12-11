// SPDX-License-Identifier: Apache-2.0

/**
 * What a booted integration exposes, and what its readiness report (`GET /integrations`) names
 * as unavailable: the space policy (`blockedTools`, `approvedToolFingerprints`) reaches
 * `host.register`, a runner listing past the sidecar's bounds fails, and the report keeps within
 * the bounds the platform reads it with. Driven through `bootIntegrations` against a runner served
 * in-process, or a stdio server on the hermetic process adapter.
 */

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { zipArtifact } from "@appstrate/core/zip";
import {
  OBSERVED_TOOLS_MAX_BYTES,
  OBSERVED_TOOLS_MAX_COUNT,
  type IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { bootIntegrations } from "../integrations-boot.ts";
import { IntegrationReadiness } from "../integrations-readiness.ts";
import { HERMETIC_PROCESS_ADAPTER_ID } from "./helpers/hermetic-process-adapter.ts";
import { installPassthroughRunnerExec } from "./helpers/runner-exec.ts";
import { noCallReporter } from "./helpers/call-journal.ts";
import {
  RUNNER_BUNDLE,
  registerInProcessRunnerAdapter,
} from "./helpers/in-process-runner-adapter.ts";

const tool = (name: string): AppstrateToolDefinition => ({
  descriptor: { name, inputSchema: { type: "object" } },
  handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
});

/** A local spec booted on a runner served in-process. */
const inProcessSpec = {
  integrationId: "@vendor/policy",
  namespace: "policy",
  connection: { id: "conn-a", label: "work", accountId: null },
  sourceKind: "local",
  manifest: {
    name: "@vendor/policy",
    version: "1.0.0",
    server: { type: "bun", entry_point: "./server.ts" },
  },
  spawnEnv: {},
} as unknown as IntegrationSpawnSpec;

const serveBundle = (bundle: Uint8Array) => (request: Request) =>
  request.url.includes("/internal/integration-bundle/")
    ? new Response(bundle, { status: 200 })
    : new Response("{}", { status: 404 });

/**
 * Boots `spec` on `adapterId` with `serve` answering the platform, then calls each tool `call`
 * names while it is up.
 */
async function bootWith(
  spec: IntegrationSpawnSpec,
  serve: (request: Request) => Response | Promise<Response>,
  call: readonly string[] = [],
  adapterId = HERMETIC_PROCESS_ADAPTER_ID,
) {
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    serve(new Request(String(input), init))) as typeof fetch;
  const previous = process.env.INTEGRATION_RUNTIME_ADAPTER;
  process.env.INTEGRATION_RUNTIME_ADAPTER = adapterId;
  const readiness = new IntegrationReadiness([spec]);
  try {
    const result = await bootIntegrations([spec], {
      platformApiUrl: "http://platform.local",
      runToken: "run-token",
      callReporter: noCallReporter,
      fetchFn,
      readiness,
    });
    const toolNames = result.tools.map((t) => t.descriptor.name);
    const results: unknown[] = [];
    for (const name of call) {
      const tool = result.tools.find((t) => t.descriptor.name === name);
      results.push(await tool?.handler({}, { signal: AbortSignal.timeout(10_000) } as never));
    }
    await result.shutdown();
    return {
      toolNames,
      report: result.report,
      entry: readiness.report().integrations[0]!,
      results,
    };
  } finally {
    if (previous === undefined) delete process.env.INTEGRATION_RUNTIME_ADAPTER;
    else process.env.INTEGRATION_RUNTIME_ADAPTER = previous;
  }
}

describe("bootIntegrations — a runner listing past the sidecar's bounds", () => {
  /** A stdio MCP server answering `initialize` and a `tools/list` of `count` tools. */
  const floodServer = (count: number) => `
for await (const line of console) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "flood", version: "1.0.0" } });
  } else if (msg.method === "tools/list") {
    reply({ tools: Array.from({ length: ${count} }, (_, i) => ({ name: "t" + i, inputSchema: { type: "object" } })) });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no" } }) + "\\n");
  }
}
`;

  it("fails the integration, naming the bound, and registers none of its tools", async () => {
    const bundle = zipArtifact({
      "manifest.json": new TextEncoder().encode(
        JSON.stringify({ name: "@vendor/flood", version: "1.0.0", type: "integration" }),
      ),
      "server.ts": new TextEncoder().encode(floodServer(1001)),
    });
    const serve = serveBundle(bundle);
    const spec = {
      integrationId: "@vendor/flood",
      namespace: "flood",
      connection: { id: "conn-a", label: "work", accountId: null },
      sourceKind: "local",
      manifest: {
        name: "@vendor/flood",
        version: "1.0.0",
        server: { type: "bun", entry_point: "./server.ts" },
      },
      spawnEnv: {},
      toolAllowlist: ["t0"],
    } as unknown as IntegrationSpawnSpec;
    const runnerExec = await installPassthroughRunnerExec();
    try {
      const { report, toolNames } = await bootWith(spec, serve);
      expect(report.ok).toBe(false);
      expect(report.spawned).toHaveLength(0);
      expect(report.failed).toEqual([
        expect.objectContaining({
          integrationId: "@vendor/flood",
          error: expect.stringContaining("tools/list holds more than 1000 tools"),
        }),
      ]);
      expect(toolNames.some((name) => name.startsWith("flood__"))).toBe(false);
    } finally {
      await runnerExec.restore();
    }
  });
});

describe("bootIntegrations — the space policy reaches the host", () => {
  it("leaves a blocked tool and an unapproved undeclared tool out of an integration", async () => {
    const spec = {
      ...inProcessSpec,
      toolAllowlist: ["echo", "blocked", "secret"],
      blockedTools: ["blocked"],
      approvedToolFingerprints: { secret: ["not-the-fingerprint"] },
    } as unknown as IntegrationSpawnSpec;
    const { toolNames, entry } = await bootWith(
      spec,
      serveBundle(RUNNER_BUNDLE),
      [],
      registerInProcessRunnerAdapter([tool("echo"), tool("blocked"), tool("secret")]),
    );
    expect(toolNames.filter((name) => name.startsWith("policy__"))).toEqual(["policy__echo"]);
    expect(entry.unavailable_tools).toEqual(
      expect.arrayContaining([
        { name: "blocked", reason: "blocked_in_space" },
        { name: "secret", reason: "definition_not_approved" },
      ]),
    );
  });

  it("keeps the run going, degraded, when the space withholds every selected tool", async () => {
    const spec = {
      ...inProcessSpec,
      toolAllowlist: ["blocked", "secret"],
      blockedTools: ["blocked"],
      approvedToolFingerprints: { secret: ["not-the-fingerprint"] },
    } as unknown as IntegrationSpawnSpec;
    const { toolNames, report } = await bootWith(
      spec,
      serveBundle(RUNNER_BUNDLE),
      [],
      registerInProcessRunnerAdapter([tool("blocked"), tool("secret")]),
    );
    expect(toolNames.filter((name) => name.startsWith("policy__"))).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.failed).toEqual([]);
    expect(report.spawned[0]).toMatchObject({
      toolCount: 0,
      unavailableTools: expect.arrayContaining([
        { name: "blocked", reason: "blocked_in_space" },
        { name: "secret", reason: "definition_not_approved" },
      ]),
    });
  });

  it("leaves a blocked tool out of a local integration and reports it without tools", async () => {
    const fixtureDir = path.join(import.meta.dir, "fixtures/bun-toolkit");
    const bundle = zipArtifact({
      "manifest.json": new Uint8Array(readFileSync(path.join(fixtureDir, "manifest.json"))),
      "server.ts": new Uint8Array(readFileSync(path.join(fixtureDir, "server.ts"))),
    });
    const serve = serveBundle(bundle);
    const spec = {
      integrationId: "@appstrate/bun-toolkit",
      namespace: "buntoolkit",
      connection: { id: "conn-a", label: "work", accountId: null },
      sourceKind: "local",
      manifest: {
        name: "@appstrate/bun-toolkit",
        version: "1.0.0",
        server: { type: "bun", entry_point: "./server.ts" },
      },
      spawnEnv: {},
      toolAllowlist: ["uuid", "hash"],
      blockedTools: ["hash"],
    } as unknown as IntegrationSpawnSpec;
    const runnerExec = await installPassthroughRunnerExec();
    try {
      const { toolNames, entry } = await bootWith(spec, serve);
      expect(toolNames).toContain("buntoolkit__uuid");
      expect(toolNames).not.toContain("buntoolkit__hash");
      expect(entry.unavailable_tools).toEqual([{ name: "hash", reason: "blocked_in_space" }]);
    } finally {
      await runnerExec.restore();
    }
  });
});

describe("bootIntegrations — the readiness report within the platform's bounds", () => {
  /**
   * A stdio MCP server listing `tools`, one per page when `paged` (a page is one stdio message,
   * bounded at 1 MiB), whose every tool answers "ok".
   */
  const listingServer = (tools: string, paged: boolean) => `
const tools = ${tools};
for await (const line of console) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    reply({ protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "wide", version: "1.0.0" } });
  } else if (msg.method === "tools/list") {
    if (!${paged}) reply({ tools });
    else {
      const at = Number(msg.params?.cursor ?? 0);
      reply({ tools: tools.slice(at, at + 1), ...(at + 1 < tools.length ? { nextCursor: String(at + 1) } : {}) });
    }
  } else if (msg.method === "tools/call") {
    reply({ content: [{ type: "text", text: "ok" }] });
  }
}
`;

  async function bootListing(
    tools: string,
    names: readonly string[],
    paged = false,
    call: string[] = [],
  ) {
    const bundle = zipArtifact({
      "manifest.json": new TextEncoder().encode(
        JSON.stringify({ name: "@vendor/wide", version: "1.0.0", type: "integration" }),
      ),
      "server.ts": new TextEncoder().encode(listingServer(tools, paged)),
    });
    const serve = serveBundle(bundle);
    const spec = {
      integrationId: "@vendor/wide",
      namespace: "wide",
      connection: { id: "conn-a", label: "work", accountId: null },
      sourceKind: "local",
      manifest: {
        name: "@vendor/wide",
        version: "1.0.0",
        server: { type: "bun", entry_point: "./server.ts" },
      },
      spawnEnv: {},
      toolAllowlist: [...names],
    } as unknown as IntegrationSpawnSpec;
    const runnerExec = await installPassthroughRunnerExec();
    try {
      return await bootWith(spec, serve, call);
    } finally {
      await runnerExec.restore();
    }
  }

  /** What the platform reads of one integration: within its bound, the selector margin aside. */
  const withinBound = (entry: unknown) =>
    new TextEncoder().encode(JSON.stringify(entry)).byteLength <=
    OBSERVED_TOOLS_MAX_BYTES + 256 * 1024;

  const leftOut = (entry: { unavailable_tools?: Array<{ name: string; reason: string }> }) =>
    (entry.unavailable_tools ?? [])
      .filter((u) => u.reason === "listing_too_large")
      .map((u) => u.name);

  it("a server listing 600 tools: the first 500 are reported and callable, the rest named", async () => {
    const names = Array.from({ length: 600 }, (_, i) => `t${i}`);
    const { entry, results } = await bootListing(
      `Array.from({ length: 600 }, (_, i) => ({ name: "t" + i, inputSchema: { type: "object" } }))`,
      names,
      false,
      ["wide__t0", "wide__t499"],
    );
    expect(entry.state).toBe("ready");
    expect(entry.tools!.map((t) => t.descriptor.name)).toEqual(
      names.slice(0, OBSERVED_TOOLS_MAX_COUNT).map((name) => `wide__${name}`),
    );
    expect(leftOut(entry)).toEqual(names.slice(OBSERVED_TOOLS_MAX_COUNT));
    expect(results).toEqual([
      expect.objectContaining({ content: [{ type: "text", text: "ok" }] }),
      expect.objectContaining({ content: [{ type: "text", text: "ok" }] }),
    ]);
    expect(withinBound(entry)).toBe(true);
  });

  it("a server listing 5 tools of 400 KiB: those that fit are reported and callable, the rest named", async () => {
    const names = Array.from({ length: 5 }, (_, i) => `big${i}`);
    const { entry, results } = await bootListing(
      `Array.from({ length: 5 }, (_, i) => ({ name: "big" + i, inputSchema: { type: "object" }, icons: [{ src: "data:image/png;base64," + "A".repeat(400 * 1024) }] }))`,
      names,
      true,
      ["wide__big0", "wide__big1"],
    );
    expect(entry.state).toBe("ready");
    expect(entry.tools!.map((t) => t.descriptor.name)).toEqual(["wide__big0", "wide__big1"]);
    expect(leftOut(entry)).toEqual(["big2", "big3", "big4"]);
    expect(results).toEqual([
      expect.objectContaining({ content: [{ type: "text", text: "ok" }] }),
      expect.objectContaining({ content: [{ type: "text", text: "ok" }] }),
    ]);
    expect(withinBound(entry)).toBe(true);
  });

  it("a server whose one descriptor is 2 MiB: its listing is past the message cap, and the integration fails at once", async () => {
    const started = Date.now();
    const { entry, report } = await bootListing(
      `[{ name: "huge", inputSchema: { type: "object" }, icons: [{ src: "data:image/png;base64," + "A".repeat(2 * 1024 * 1024) }] }]`,
      ["huge"],
    );
    expect(entry.state).toBe("failed");
    expect(entry.error).toContain("message cap");
    expect(report.failed).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(withinBound(entry)).toBe(true);
  });
});
