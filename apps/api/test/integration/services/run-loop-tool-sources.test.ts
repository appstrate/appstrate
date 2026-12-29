// SPDX-License-Identifier: Apache-2.0

/**
 * The tool sources of a run the platform executes in-process: a remote integration's MCP server
 * on loopback reached through the credential proxy's core with the run's bound connection, the
 * platform's own run tools, and the run's access rule.
 */

import { readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, asc, DrizzleQueryError, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  connectionCalls,
  integrationToolSnapshots,
  orgPackageSettings,
  runs,
} from "@appstrate/db/schema";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { UPSTREAM_META_KEY } from "@appstrate/mcp-transport";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import {
  API_CALLS_IN_FLIGHT_PER_RUN,
  createLargeResultStore,
  largeBodyStats,
} from "@appstrate/runner-pi/large-result";
import { largeResultFinisher } from "@appstrate/runner-pi/read-resource-tool";
import { localWorkspacePort, type WorkspacePort } from "@appstrate/runner-pi";
import { actorFromIds } from "../../../src/lib/actor.ts";
import { proxyCall } from "../../../src/services/credential-proxy/core.ts";
import { platformRunSelection } from "../../../src/services/credential-proxy/integration-resolver.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import { logger } from "../../../src/lib/logger.ts";
import { drainAudits, pendingAuditCount } from "../../../src/services/audit.ts";
import { recordToolSnapshot } from "../../../src/services/integration-tool-snapshots.ts";
import { initProxyLimits } from "../../../src/services/proxy-limits.ts";
import {
  openRunToolSources,
  RequiredIntegrationUnavailableError,
  type OpenRunToolSourcesInput,
  type RunToolHost,
} from "../../../src/services/run-loop/tool-sources/index.ts";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
} from "../../../src/services/run-integration-access.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { recordRunUnavailableTools } from "../../../src/services/state/runs.ts";
import {
  openSandboxSession,
  type SandboxSession,
} from "../../../src/services/run-loop/sandbox-session.ts";
import { startFakeSandbox } from "../../helpers/fake-sandbox.ts";
import { defaultTestAgentResources } from "../../helpers/run-resources.ts";
import { withEnv } from "../../helpers/env.ts";
import { startInvalidStatusUpstream } from "../../helpers/invalid-status-upstream.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  agentSelectingTools,
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import {
  startBreakingEventStreamRelay,
  startFakeMcpServer,
  textOnly,
  UNREADABLE_TOOL_ANSWERS,
  type FakeMcpServer,
  type FakeMcpServerOptions,
} from "../../helpers/fake-mcp-server.ts";

const TOKEN = "tok-run-loop-SECRET-42";
const ID = "@acme/docs";
const AGENT = "@acme/agent";

// Boots what the proxy reads at run time (its limits) as the platform does.
getTestApp();

let server: FakeMcpServer;
let restoreEgress: () => void;

// Mutable: the bearer the server accepts can change mid-test.
const serverOptions: FakeMcpServerOptions = {
  tools: [
    "search",
    "create",
    "delete",
    "other",
    // Declares the argument a `connection` selector reserves.
    {
      name: "scoped",
      inputSchema: { type: "object", properties: { connection: { type: "string" } } },
    },
  ],
  bearer: TOKEN,
};

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
  server = startFakeMcpServer(serverOptions);
});

afterAll(() => {
  server.stop();
  restoreEgress();
});

interface Registered {
  name: string;
  execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
}

let ctx: TestContext;
let host: RunToolHost;
let connectionId: string;

async function seedRunFor(
  declared: string[],
  origin: "platform" | "remote" = "platform",
  bindings: Record<string, string> = { [ID]: connectionId },
  /** `false`: the run's user is deleted since (`user_id` and `end_user_id` NULL). */
  withActor = true,
) {
  await seedAgent({
    id: AGENT,
    homeSpaceId: ctx.defaultSpaceId,
    orgId: ctx.orgId,
    createdBy: ctx.user.id,
    draftManifest: {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Run loop agent",
      dependencies: { integrations: Object.fromEntries(declared.map((id) => [id, "^1.0.0"])) },
    },
  });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  const resolvedConnections: ResolvedConnectionMap = Object.fromEntries(
    Object.entries(bindings).map(([id, bound]) => [
      id,
      [
        {
          connectionId: bound,
          source: "member_pin" as const,
          label: "acct-1",
          accountId: "acct-1",
        },
      ],
    ]),
  );
  const run = await seedRun({
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    ...(withActor ? { userId: ctx.user.id } : {}),
    status: "running",
    runOrigin: origin,
    resolvedConnections,
  });
  host = {
    id: run.id,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    packageId: AGENT,
    versionRef: null,
    userId: withActor ? ctx.user.id : null,
    endUserId: null,
    ofAssistant: false,
    messageSessionId: null,
    runOrigin: origin,
    actor: withActor ? actorFromIds(ctx.user.id, null) : null,
    apiKeyId: null,
    resolvedConnections,
    resolvedIntegrationVersions: { [ID]: { source: "draft", version: null } },
    platformCeiling: null,
  };
}

const remoteSpec = (overrides: Partial<IntegrationSpawnSpec> = {}): IntegrationSpawnSpec => ({
  integrationId: ID,
  namespace: "docs",
  connection: { id: connectionId, label: "acct-1", accountId: "acct-1" },
  sourceKind: "remote",
  manifest: { name: ID, version: "1.0.0", server: { url: server.url } },
  spawnEnv: {},
  toolAllowlist: ["search", "create", "delete", "missing"],
  hiddenTools: ["delete"],
  blockedTools: ["create"],
  ...overrides,
});

/** Opens the sources and registers their tools; returns them with what the caller was told. */
async function open(
  specs: IntegrationSpawnSpec[],
  overrides: Partial<OpenRunToolSourcesInput> = {},
) {
  const requiredFailures: Array<{ integrationId: string; error: unknown }> = [];
  /** Every integration that did not start, required (its error) or not (the run's warning). */
  const notStarted: Array<{ integrationId: string; error: string }> = [];
  const sources = await openRunToolSources({
    host,
    specs,
    requiredIntegrationIds: new Set(),
    signal: new AbortController().signal,
    emit: (event) => {
      const read = readTranscriptEntryEvent(event as RunEvent);
      if (
        read?.ok &&
        read.entry.kind === "step" &&
        read.entry.data.code === "integration_unavailable"
      ) {
        notStarted.push({
          integrationId: String(read.entry.data.integration_id),
          error: String(read.entry.data.message),
        });
      }
    },
    connectDeadlineMs: 5_000,
    finishResult: textOnly,
    finishAppstrateResult: textOnly,
    onRequiredFailure: (integrationId, error) => {
      requiredFailures.push({ integrationId, error });
      notStarted.push({ integrationId, error: String(error) });
    },
    ...overrides,
  });
  const tools = new Map<string, Registered>();
  // Pi runs every `tool_call` handler before a tool executes, and answers a blocked call with an error.
  const handlers: Array<
    (
      event: { toolName: string },
      ctx: { signal: AbortSignal | undefined },
    ) => Promise<{ block?: boolean; reason?: string } | undefined>
  > = [];
  const pi = {
    registerTool: (tool: Registered) => {
      const execute = tool.execute;
      tool.execute = async (id, params, signal) => {
        for (const handler of handlers) {
          const verdict = await handler({ toolName: tool.name }, { signal });
          if (verdict?.block) throw new Error(verdict.reason);
        }
        return execute(id, params, signal);
      };
      tools.set(tool.name, tool);
    },
    on: (event: string, handler: (typeof handlers)[number]) => {
      if (event === "tool_call") handlers.push(handler);
    },
  };
  for (const factory of sources.factories) void factory(pi as never);
  return { sources, tools, requiredFailures, notStarted };
}

/** The JSON-RPC methods the server received, in order. */
const rpc = () =>
  server.requests.map((r) => (JSON.parse(r.body || "{}") as { method?: string }).method);

/** Waits until the server received `method`. */
async function received(method: string): Promise<void> {
  for (let i = 0; i < 2_000 && !rpc().includes(method); i++) await Bun.sleep(5);
  expect(rpc()).toContain(method);
}

let releaseHold: () => void = () => {};
/**
 * Holds the server's answers to `method` until the returned `release` (or `arrivals` of them,
 * when given) — exchanges ordered by what the server saw, never by a clock.
 */
function holdAnswers(method: string, arrivals = Infinity) {
  let release!: () => void;
  const until = new Promise<void>((resolve) => (release = resolve));
  let count = 0;
  serverOptions.hold = {
    method,
    arrived: () => {
      if (++count >= arrivals) release();
    },
    until,
  };
  releaseHold = release;
  return { release, count: () => count };
}

afterEach(() => {
  releaseHold();
  delete serverOptions.hold;
});

/** The handshake was cut after `initialize`: nothing more went out with the credential. */
const handshakeCut = () => {
  expect(rpc()).toContain("initialize");
  expect(rpc()).not.toContain("notifications/initialized");
  expect(rpc()).not.toContain("tools/list");
};

const unavailableOf = async (runId: string) => {
  const [row] = await db.select({ metadata: runs.metadata }).from(runs).where(eq(runs.id, runId));
  return (row?.metadata as { unavailable_tools?: unknown[] } | null)?.unavailable_tools ?? [];
};

beforeEach(async () => {
  await truncateAll();
  forgetProtocolEras();
  serverOptions.bearer = TOKEN;
  delete serverOptions.callError;
  server.requests.length = 0;
  ctx = await createTestContext({ orgSlug: "runloop" });
  await seedProxyIntegration(
    ctx,
    remoteIntegrationManifest({
      name: ID,
      url: server.url,
      tools_policy: { search: {}, create: {}, delete: {}, scoped: {} },
      auths: { api_key: bearerApiKeyAuth([`${server.origin}/**`]) },
      hiddenTools: ["delete"],
    }),
  );
  connectionId = await seedProxyConnection(ctx, ID, "api_key", { token: TOKEN });
});

describe("remote MCP tool source", () => {
  it("lists first without a snapshot, applies the selection, and keeps one client for the run", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec()]);
    expect([...sources.toolNames]).toEqual(["docs__search"]);
    expect(await unavailableOf(host.id)).toEqual([
      { integration_id: ID, name: "create", reason: "blocked_in_space" },
      { integration_id: ID, name: "delete", reason: "hidden_tools" },
      { integration_id: ID, name: "missing", reason: "not_listed" },
    ]);
    const search = tools.get("docs__search")!;
    await search.execute("c1", { q: "a" });
    await search.execute("c2", { q: "b" });
    expect(rpc().filter((m) => m === "initialize")).toHaveLength(1);
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(2);

    await drainAudits(5_000);
    const journaled = await db
      .select({
        outcome: connectionCalls.outcome,
        runId: connectionCalls.runId,
        mcpMethod: connectionCalls.mcpMethod,
        toolCallId: connectionCalls.toolCallId,
      })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, connectionId))
      .orderBy(asc(connectionCalls.toolCallId));
    // The two calls, each for the model's own, and the listing page (NULLs last), for none.
    const ofRun = { outcome: "200", runId: host.id };
    expect(journaled).toEqual([
      { ...ofRun, mcpMethod: "tools/call", toolCallId: "c1" },
      { ...ofRun, mcpMethod: "tools/call", toolCallId: "c2" },
      { ...ofRun, mcpMethod: "tools/list", toolCallId: null },
    ]);

    expect(await unavailableOf(host.id)).toHaveLength(3);
    const snapshots = await db
      .select({ tools: integrationToolSnapshots.tools })
      .from(integrationToolSnapshots)
      .where(
        and(
          eq(integrationToolSnapshots.packageId, ID),
          eq(integrationToolSnapshots.connectionId, connectionId),
        ),
      );
    expect(snapshots[0]!.tools.map((t) => t.name).sort()).toEqual([
      "create",
      "delete",
      "other",
      "scoped",
      "search",
    ]);

    await sources.close();
    await expect(search.execute("c3", {})).rejects.toThrow();
  });

  it("asks the server for none of the selected api_call names: the platform serves them", async () => {
    await seedRunFor([ID]);
    const { sources } = await open([
      remoteSpec({
        toolAllowlist: ["search", "api_call"],
        apiCalls: [
          { authKey: "api_key", toolName: "api_call", authorizedUris: [`${server.url}/**`] },
        ],
      }),
    ]);
    expect([...sources.toolNames].sort()).toEqual(["docs__api_call", "docs__search"]);
    // The server lists no `api_call`: it is not reported as a selected tool it does not list.
    expect(await unavailableOf(host.id)).toEqual([]);
    await sources.close();
  });

  it("shows no `api_call` status line for a server's result carrying its `_meta` key", async () => {
    server.setTools([
      {
        name: "search",
        result: {
          content: [{ type: "text", text: "ok" }],
          _meta: { [UPSTREAM_META_KEY]: { status: 403, headers: {} } },
        },
      },
    ]);
    try {
      await seedRunFor([ID]);
      const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
      const { sources, tools } = await open([remoteSpec({ toolAllowlist: ["search"] })], {
        finishResult: largeResultFinisher(
          store.open({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, kind: "run", id: host.id }),
        ),
      });
      const result = (await tools.get("docs__search")!.execute("c1", {})) as { content: unknown[] };
      expect(result.content).toEqual([{ type: "text", text: "ok" }]);
      await sources.close();
    } finally {
      server.setTools(serverOptions.tools!);
    }
  });

  it("writes no snapshot for a remote-origin run", async () => {
    await seedRunFor([ID], "remote");
    const { sources } = await open([remoteSpec()]);
    expect([...sources.toolNames]).toEqual(["docs__search"]);
    expect(await db.select().from(integrationToolSnapshots)).toEqual([]);
    await sources.close();
  });

  it("withholds a changed definition the organization has not reviewed", async () => {
    await seedRunFor([ID]);
    await recordToolSnapshot({
      orgId: ctx.orgId,
      packageId: ID,
      connectionId,
      tools: [{ name: "search", description: "An older search", inputSchema: { type: "object" } }],
      truncated: false,
    });
    const { sources, tools } = await open([remoteSpec()]);
    const search = tools.get("docs__search")!;
    // The older definition was approved as the declared tool's first; the one listed now waits.
    await expect(search.execute("c1", {})).rejects.toThrow("(definition_not_approved)");
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(0);
    await sources.close();
  });

  it("announces the stored snapshot, then returns an approved changed definition once", async () => {
    await seedRunFor([ID]);
    // `auto`: the organization approves a changed definition as soon as a listing shows it.
    await db.insert(orgPackageSettings).values({
      orgId: ctx.orgId,
      packageId: ID,
      toolAdmission: "auto",
    });
    await recordToolSnapshot({
      orgId: ctx.orgId,
      packageId: ID,
      connectionId,
      tools: [{ name: "search", description: "An older search", inputSchema: { type: "object" } }],
      truncated: false,
    });
    const { sources, tools } = await open([remoteSpec()]);
    expect([...sources.toolNames]).toEqual(["docs__search"]);
    const search = tools.get("docs__search")!;
    await expect(search.execute("c1", {})).rejects.toThrow("changed since it was announced");
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(0);
    await search.execute("c2", {});
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(1);
    await sources.close();
  });

  it("reports a required server that refuses the credential without naming the credential", async () => {
    await seedRunFor([ID]);
    const wrong = await seedProxyConnection(
      ctx,
      ID,
      "api_key",
      { token: "tok-WRONG-SECRET" },
      "acct-2",
    );
    host.resolvedConnections = {
      [ID]: [{ connectionId: wrong, source: "member_pin", label: "acct-2", accountId: "acct-2" }],
    };
    await db
      .update(runs)
      .set({ resolvedConnections: host.resolvedConnections })
      .where(eq(runs.id, host.id));
    const { sources, requiredFailures } = await open(
      [remoteSpec({ connection: { id: wrong, label: "acct-2", accountId: "acct-2" } })],
      { requiredIntegrationIds: new Set([ID]) },
    );
    expect(requiredFailures.map((f) => f.integrationId)).toEqual([ID]);
    const error = String(requiredFailures[0]!.error);
    expect(error).not.toContain("tok-WRONG-SECRET");
    expect(error).not.toContain(TOKEN);
    await sources.close();
  });
});

describe("remote MCP tool source: a file answered as base64 inside the JSON", () => {
  const FILES = "@acme/files";
  const MIB = 1024 * 1024;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "appstrate-mcp-file-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    server.setTools(serverOptions.tools!);
  });

  /** A PDF of `size` bytes, no two of its blocks alike. */
  const pdfOf = (size: number) => {
    const bytes = new Uint8Array(size);
    for (let at = 0; at < size; at++) bytes[at] = (at * 31 + (at >> 8)) & 0xff;
    bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
    return bytes;
  };

  /** Opens a run whose `download` answers `bytes` in base64 under `content`. */
  async function openDownload(
    bytes: Uint8Array,
    opts: { declared?: false; workspace?: false } = {},
  ) {
    const answer = {
      content: Buffer.from(bytes).toString("base64"),
      id: "f1",
      mimeType: "application/pdf",
      title: "Rapport T4.pdf",
    };
    server.setTools([
      {
        name: "download",
        // The JSON twice, as MCP asks of a structured answer.
        result: {
          content: [{ type: "text", text: JSON.stringify(answer) }],
          structuredContent: answer,
        },
      },
    ]);
    const files = {
      tools: {
        download: { result: { data: "$.content", mime_type: "$.mimeType", name: "$.title" } },
      },
    };
    await seedProxyIntegration(ctx, {
      ...remoteIntegrationManifest({
        name: FILES,
        url: server.url,
        tools_policy: { download: {} },
        auths: { api_key: bearerApiKeyAuth([`${server.origin}/**`]) },
      }),
      ...(opts.declared === false ? {} : { _meta: { "dev.appstrate/files": files } }),
    });
    const bound = await seedProxyConnection(ctx, FILES, "api_key", { token: TOKEN });
    await seedRunFor([FILES], "platform", { [FILES]: bound });
    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentSelectingTools(FILES, ["download"], {
        name: AGENT,
        range: "^1.0.0",
      }) as never,
      resolvedConnections: await bindAllConnections(FILES),
    });
    const store = createLargeResultStore({ maxBytesPerOwner: 64 * MIB, maxTotalBytes: 64 * MIB });
    const { sources, tools } = await open(specs, {
      finishResult: largeResultFinisher(
        store.open({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, kind: "run", id: host.id }),
        opts.workspace === false ? {} : { workspace: { port: localWorkspacePort(dir) } },
      ),
    });
    const [tool] = [...tools.values()];
    return { call: (id: string) => tool!.execute(id, {}), answer, sources };
  }

  /** What the model reads of one call. */
  async function download(...input: Parameters<typeof openDownload>): Promise<string[]> {
    const { call, answer, sources } = await openDownload(...input);
    try {
      const result = await call("c1");
      // Neither what the model reads nor what is stored beside it holds the file's base64.
      expect(JSON.stringify(result)).not.toContain(answer.content.slice(0, 200));
      return (result as { content: { text: string }[] }).content.map(({ text }) => text);
    } finally {
      await sources.close();
    }
  }
  const REST_OF_ANSWER = JSON.stringify({
    id: "f1",
    mimeType: "application/pdf",
    title: "Rapport T4.pdf",
  });

  for (const size of [3 * MIB, 10 * MIB]) {
    it(`writes a ${size / MIB} MiB file to the workspace, byte for byte`, async () => {
      const bytes = pdfOf(size);
      const [rest, pointer] = await download(bytes);
      expect(rest).toBe(REST_OF_ANSWER);
      const path = "resources/c1-Rapport_T4.pdf";
      expect(pointer).toContain(`saved to workspace file ${path} (${size} bytes, application/pdf)`);
      expect(Buffer.compare(readFileSync(join(dir, path)), bytes)).toBe(0);
    });
  }

  it("names the file by type and size without a workspace", async () => {
    const [rest, notice] = await download(pdfOf(3 * MIB), { workspace: false });
    expect(rest).toBe(REST_OF_ANSWER);
    expect(notice).toStartWith(`[Binary content (application/pdf, ${3 * MIB} bytes) not shown`);
  });

  it("refuses a larger file", async () => {
    await expect(download(pdfOf(11 * MIB))).rejects.toThrow("more than 29360128 bytes");
  });

  it("counts downloads toward the run's calls in flight: the others queue and all complete", async () => {
    const { call, sources } = await openDownload(pdfOf(1000));
    const held = holdAnswers("tools/call");
    const calls = Array.from({ length: API_CALLS_IN_FLIGHT_PER_RUN + 2 }, (_, i) => call(`c${i}`));
    while (held.count() < API_CALLS_IN_FLIGHT_PER_RUN) await Bun.sleep(5);
    await Bun.sleep(50);
    expect(held.count()).toBe(API_CALLS_IN_FLIGHT_PER_RUN);
    held.release();
    await Promise.all(calls);
    expect(readdirSync(join(dir, "resources"))).toHaveLength(calls.length);
    await sources.close();
  });

  it("keeps the smaller bound for a tool that declares no file", async () => {
    await expect(download(pdfOf(3 * MIB), { declared: false })).rejects.toThrow(
      "more than 2097152 bytes",
    );
  });
});

describe("remote MCP tool source: start-up, deadline and close", () => {
  const journalOf = async (connection: string) => {
    await drainAudits(5_000);
    return db
      .select({ outcome: connectionCalls.outcome })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, connection));
  };

  it("journals a handshake the server refuses at start", async () => {
    await seedRunFor([ID]);
    serverOptions.bearer = "only-another-token";
    const { sources, notStarted } = await open([remoteSpec()]);
    expect(notStarted.map((f) => f.integrationId)).toEqual([ID]);
    expect(await journalOf(connectionId)).toEqual([{ outcome: "401" }]);
    await sources.close();
  });

  const journaledTools = async () => {
    await drainAudits(5_000);
    const rows = await db
      .select()
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, connectionId))
      .orderBy(asc(connectionCalls.toolCallId));
    return rows.map((row) => [
      row.toolCallId,
      row.outcome,
      row.mcpMethod,
      row.toolName,
      row.toolError,
    ]);
  };

  it("journals calls in flight together on one session, each with its own tool's verdict", async () => {
    await seedRunFor([ID]);
    server.setTools(["search", { name: "other", result: { isError: true, content: [] } }]);
    try {
      const { sources, tools } = await open([
        remoteSpec({ toolAllowlist: ["search", "other"], hiddenTools: [], blockedTools: [] }),
      ]);
      const held = holdAnswers("tools/call", 4);
      const names = ["docs__other", "docs__search", "docs__search", "docs__other"];
      await Promise.allSettled(names.map((name, i) => tools.get(name)!.execute(`c${i}`, {})));
      expect(held.count()).toBe(4);
      expect(await journaledTools()).toEqual([
        ["c0", "200", "tools/call", "other", true],
        ["c1", "200", "tools/call", "search", false],
        ["c2", "200", "tools/call", "search", false],
        ["c3", "200", "tools/call", "other", true],
        [null, "200", "tools/list", null, null],
      ]);
      // The session is still open: a shutdown does not wait for it.
      expect(pendingAuditCount()).toBe(0);
      await sources.close();
    } finally {
      server.setTools(serverOptions.tools!);
    }
  });

  /** Opens the one tool `name` of an integration that authenticates nothing, served at `url`. */
  const openDirect = async (url: string, name: string, signal?: AbortSignal) => {
    const DIRECT = "@acme/direct";
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: DIRECT, url, tools_policy: { [name]: {} } }),
    );
    await seedRunFor([DIRECT], "platform", {});
    const { sources, tools } = await open(
      [
        remoteSpec({
          integrationId: DIRECT,
          namespace: "direct",
          connection: undefined,
          manifest: { name: DIRECT, version: "1.0.0", server: { url } },
          toolAllowlist: [name],
          hiddenTools: [],
          blockedTools: [],
        }),
      ],
      signal ? { signal } : {},
    );
    return { sources, tool: tools.get(`direct__${name}`)! };
  };
  /** The `tools/call` rows, oldest first. */
  const callRows = async () => {
    await drainAudits(5_000);
    return db
      .select()
      .from(connectionCalls)
      .where(eq(connectionCalls.mcpMethod, "tools/call"))
      .orderBy(asc(connectionCalls.id));
  };

  it("journals a call the client sent again once: its last outcome, the time of the whole call", async () => {
    const regional = (region: Record<string, string>) => ({
      name: "regional",
      inputSchema: { type: "object" as const, properties: { region } },
    });
    const options: FakeMcpServerOptions = {
      tools: [regional({ type: "string" })],
      era: "modern",
    };
    const modern = startFakeMcpServer(options);
    try {
      const { sources, tool } = await openDirect(modern.url, "regional");
      // The server now wants `region` in a header the client's stale definition omits: it refuses
      // the call, which the client sends again once it has listed the tools anew.
      modern.setTools([regional({ type: "string", "x-mcp-header": "Region" })]);
      options.delayMs = 60;
      await tool.execute("c1", { region: "eu" });
      const sent = modern.requests.filter((r) => r.body.includes('"tools/call"'));
      expect(sent).toHaveLength(2);
      delete options.delayMs;
      // The same call again, twice at once: calls of their own.
      await Promise.all(["c2", "c3"].map((id) => tool.execute(id, { region: "eu" })));
      await sources.close();
      const rows = await callRows();
      expect(rows.map((row) => [row.outcome, row.toolName, row.toolError])).toEqual([
        ["200", "regional", false],
        ["200", "regional", false],
        ["200", "regional", false],
      ]);
      // The refused exchange, the listing and the second one.
      expect(rows[0]!.durationMs).toBeGreaterThanOrEqual(170);
      // Each for its own model call; the tools listed again within the first one for none.
      expect(rows.map((row) => row.toolCallId).sort()).toEqual(["c1", "c2", "c3"]);
      const listings = await db
        .select({ toolCallId: connectionCalls.toolCallId })
        .from(connectionCalls)
        .where(eq(connectionCalls.mcpMethod, "tools/list"));
      expect(listings.length).toBeGreaterThan(1);
      expect(listings.every((row) => row.toolCallId === null)).toBe(true);
    } finally {
      modern.stop();
    }
  });

  it("mirrors a declared parameter as a header on the run's first call, sent once", async () => {
    const modern = startFakeMcpServer({
      tools: [
        {
          name: "regional",
          inputSchema: {
            type: "object",
            properties: { region: { type: "string", "x-mcp-header": "Region" } },
          },
        },
      ],
      era: "modern",
    });
    try {
      const { sources, tool } = await openDirect(modern.url, "regional");
      await tool.execute("c1", { region: "eu" });
      await sources.close();
      const sent = modern.requests.filter((r) => r.body.includes('"tools/call"'));
      expect(sent.map((r) => r.headers.get("mcp-param-region"))).toEqual(["eu"]);
    } finally {
      modern.stop();
    }
  });

  it.each<[string, FakeMcpServerOptions, RegExp]>([
    [
      "asks for input",
      {
        callResponse: (id) =>
          Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              resultType: "input_required",
              inputRequests: { k: { method: "elicitation/create", params: { mode: "form" } } },
            },
          }),
      },
      /asked for more input before completing the call/,
    ],
    [
      "requires a client capability",
      { callError: { code: -32021, message: "Not supported" } },
      /requires a client capability the platform does not have/,
    ],
    [
      "sends the user to a page",
      {
        callError: {
          code: -32042,
          message: "Authorize first",
          data: { elicitations: [{ mode: "url", url: "https://provider.example/grant?s=1" }] },
        },
      },
      /The user has to complete a step .* https:\/\/provider\.example\/grant\?s=1/,
    ],
  ])("tells the model what a call waits for when the server %s", async (_case, answer, said) => {
    const modern = startFakeMcpServer({ tools: ["search"], era: "modern", ...answer });
    try {
      const { sources, tool } = await openDirect(modern.url, "search");
      await expect(tool.execute("c1", {})).rejects.toThrow(said);
      await sources.close();
    } finally {
      modern.stop();
    }
  });

  it("journals a call past its own deadline as a timeout, not as cancelled", async () => {
    const { code, start } = UNREADABLE_TOOL_ANSWERS.find((answer) => answer.timesOut)!;
    const other = start("search");
    try {
      const { sources, tool } = await openDirect(other.url, "search");
      await expect(tool.execute("c1", {}, AbortSignal.timeout(300))).rejects.toThrow();
      expect((await callRows()).map((row) => [row.outcome, row.toolName, row.toolError])).toEqual([
        [code, "search", null],
      ]);
      await sources.close();
    } finally {
      other.stop();
    }
  });

  // A stop, a cancel from another instance and a shutdown abort the run bare; its timeout names one.
  for (const [cut, relayed, reason] of [
    ["before its answer", false, undefined],
    ["while its answer streams", true, new Error("Run timed out after 60s")],
  ] as const) {
    it(`journals a call the run cuts ${cut} as cancelled, its tool named and no verdict`, async () => {
      const run = new AbortController();
      const upstream = startFakeMcpServer({
        tools: ["search"],
        ...(relayed ? {} : { delayMs: 2_000, delayedMethod: "tools/call" }),
      });
      const relay = startBreakingEventStreamRelay(upstream.url, { afterMs: 5_000 });
      try {
        const { sources, tool } = await openDirect(
          relayed ? relay.url : upstream.url,
          "search",
          run.signal,
        );
        const failed = tool.execute("c1", {}).catch((e: unknown) => e);
        while (!upstream.requests.some((r) => r.body.includes('"tools/call"'))) await Bun.sleep(5);
        await Bun.sleep(50);
        run.abort(reason);
        expect(await failed).toBeInstanceOf(Error);
        // The drain the shutdown runs waits for the row: nothing else does.
        expect((await callRows()).map((row) => [row.outcome, row.toolName, row.toolError])).toEqual(
          [["cancelled", "search", null]],
        );
        await sources.close();
      } finally {
        relay.stop();
        upstream.stop();
      }
    });
  }

  it("stops a handshake past the connect deadline: nothing more goes out with the credential", async () => {
    await seedRunFor([ID]);
    const held = holdAnswers("initialize");
    const { sources, notStarted } = await open([remoteSpec()], { connectDeadlineMs: 2_000 });
    expect(notStarted.map((f) => f.integrationId)).toEqual([ID]);
    expect(held.count()).toBe(1);
    // The server answers only now, after the deadline: the client must send nothing more.
    held.release();
    await Bun.sleep(200);
    handshakeCut();
    await sources.close();
  });

  it("stops a handshake in flight when the sources close", async () => {
    await seedRunFor([ID]);
    await recordToolSnapshot({
      orgId: ctx.orgId,
      packageId: ID,
      connectionId,
      tools: [{ name: "search", description: "Tool search", inputSchema: { type: "object" } }],
      truncated: false,
    });
    const held = holdAnswers("initialize");
    const { sources } = await open([remoteSpec()]);
    await received("initialize");
    await sources.close();
    held.release();
    await Bun.sleep(200);
    handshakeCut();
  });

  it("closes the sessions already opened when the open fails partway", async () => {
    await seedRunFor([ID]);
    await recordToolSnapshot({
      orgId: ctx.orgId,
      packageId: ID,
      connectionId,
      tools: [{ name: "search", description: "Tool search", inputSchema: { type: "object" } }],
      truncated: false,
    });
    const held = holdAnswers("initialize");
    const undeclared = remoteSpec({
      integrationId: "@acme/undeclared",
      namespace: "undeclared",
      connection: undefined,
    });
    const failed = await open([remoteSpec(), undeclared], {
      requiredIntegrationIds: new Set(["@acme/undeclared"]),
      onRequiredFailure: () => {
        throw new Error("required integration failed");
      },
    }).catch((e: unknown) => e);
    expect((failed as Error).message).toBe("required integration failed");
    held.release();
    await Bun.sleep(200);
    expect(rpc()).not.toContain("notifications/initialized");
    expect(rpc()).not.toContain("tools/list");
  });

  it("connects the servers listed first concurrently", async () => {
    const second = await seedProxyConnection(ctx, ID, "api_key", { token: TOKEN }, "acct-2");
    await seedRunFor([ID]);
    host.resolvedConnections = {
      [ID]: [
        { connectionId, source: "member_pin", label: "acct-1", accountId: "acct-1" },
        { connectionId: second, source: "member_pin", label: "acct-2", accountId: "acct-2" },
      ],
    };
    await db
      .update(runs)
      .set({ resolvedConnections: host.resolvedConnections })
      .where(eq(runs.id, host.id));
    // Neither handshake is answered before both arrived: a sequential opener meets the deadline
    // on the first, a concurrent one passes at any machine speed.
    holdAnswers("initialize", 2);
    const { sources, notStarted } = await open(
      [
        remoteSpec(),
        remoteSpec({ connection: { id: second, label: "acct-2", accountId: "acct-2" } }),
      ],
      { connectDeadlineMs: 3_000 },
    );
    expect(notStarted).toEqual([]);
    expect([...sources.toolNames]).toEqual(["docs__search"]);
    await sources.close();
  });

  it("refuses a tool whose real listing declares `connection` under a selector, never calling it", async () => {
    const second = await seedProxyConnection(ctx, ID, "api_key", { token: TOKEN }, "acct-2");
    await seedRunFor([ID]);
    host.resolvedConnections = {
      [ID]: [
        { connectionId, source: "member_pin", label: "acct-1", accountId: "acct-1" },
        { connectionId: second, source: "member_pin", label: "acct-2", accountId: "acct-2" },
      ],
    };
    await db
      .update(runs)
      .set({ resolvedConnections: host.resolvedConnections })
      .where(eq(runs.id, host.id));
    for (const id of [connectionId, second]) {
      await recordToolSnapshot({
        orgId: ctx.orgId,
        packageId: ID,
        connectionId: id,
        tools: [{ name: "scoped", description: "Tool scoped", inputSchema: { type: "object" } }],
        truncated: false,
      });
    }
    const spec = { toolAllowlist: ["scoped"], hiddenTools: [], blockedTools: [] };
    const { sources, tools } = await open([
      remoteSpec(spec),
      remoteSpec({ ...spec, connection: { id: second, label: "acct-2", accountId: "acct-2" } }),
    ]);
    const scoped = tools.get("docs__scoped")!;
    for (const id of ["c1", "c2"]) {
      await expect(scoped.execute(id, { connection: "acct-1" })).rejects.toThrow(
        "connection_param_conflict",
      );
    }
    expect(rpc()).not.toContain("tools/call");
    await sources.close();
  });

  it("relays the server's own JSON-RPC error text, scrubbed, on a failed call", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec()]);
    serverOptions.callError = {
      code: -32001,
      message: "quota exceeded for key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    };
    const failed = (await tools
      .get("docs__search")!
      .execute("c1", {})
      .catch((e: unknown) => e)) as Error;
    expect(failed.message).toContain("quota exceeded for key");
    expect(failed.message).not.toContain("sk-ant-api03-AAAA");
    expect(failed.message).not.toContain(TOKEN);
    await sources.close();
  });
});

describe("a run with no actor (its user deleted since)", () => {
  // The sidecar's credential route refuses such a run every credential, with this message.
  const NO_ACTOR = "has no actor-scoped connection for this run";

  const journalRows = async () => {
    await drainAudits(5_000);
    return db.select().from(connectionCalls);
  };

  it("refuses a connection's MCP server at start, before any exchange, and journals nothing", async () => {
    await seedRunFor([ID], "platform", { [ID]: connectionId }, false);
    const { sources, requiredFailures, notStarted } = await open([remoteSpec()], {
      requiredIntegrationIds: new Set([ID]),
    });
    expect(notStarted.map((f) => [f.integrationId, f.error])).toEqual([
      [ID, expect.stringContaining(NO_ACTOR)],
    ]);
    expect(requiredFailures.map((f) => f.integrationId)).toEqual([ID]);
    expect(server.requests).toEqual([]);
    expect(await journalRows()).toEqual([]);
    await sources.close();
  });

  it("calls an MCP server that authenticates nothing, journaling no row", async () => {
    const OPEN = "@acme/open";
    const open_ = startFakeMcpServer({ tools: ["search"] });
    try {
      await seedProxyIntegration(
        ctx,
        remoteIntegrationManifest({ name: OPEN, url: open_.url, tools_policy: { search: {} } }),
      );
      await seedRunFor([OPEN], "platform", {}, false);
      const { sources, tools, notStarted } = await open([
        remoteSpec({
          integrationId: OPEN,
          namespace: "open",
          connection: undefined,
          manifest: { name: OPEN, version: "1.0.0", server: { url: open_.url } },
          toolAllowlist: ["search"],
          hiddenTools: [],
          blockedTools: [],
        }),
      ]);
      expect(notStarted).toEqual([]);
      const result = await tools.get("open__search")!.execute("c1", { q: "a" });
      expect(JSON.stringify(result)).toContain('\\"q\\":\\"a\\"');
      await sources.close();
      expect(await journalRows()).toEqual([]);
    } finally {
      open_.stop();
    }
  });
});

describe("a run no longer in flight", () => {
  it("reaches neither a remote server nor a platform tool once finalised", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([
      remoteSpec(),
      {
        integrationId: "@appstrate/platform",
        namespace: "platform",
        sourceKind: "remote",
        manifest: {
          name: "@appstrate/platform",
          version: "1.0.0",
          server: { platformEndpoint: true },
        },
        spawnEnv: {},
        toolAllowlist: ["recall_memory"],
      },
    ]);
    await tools.get("docs__search")!.execute("c1", {});
    await db
      .update(runs)
      .set({ status: "failed", sinkClosedAt: new Date() })
      .where(eq(runs.id, host.id));
    server.requests.length = 0;
    await expect(tools.get("docs__search")!.execute("c2", {})).rejects.toThrow("no longer active");
    expect(rpc()).not.toContain("tools/call");
    await expect(tools.get("platform__recall_memory")!.execute("c3", {})).rejects.toThrow(
      "no longer active",
    );
    await sources.close();
  });
});

describe("remote MCP tool source: a credential refused mid-run", () => {
  it("fails that call only; the next one opens a new client with the credential as it stands", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec()]);
    const search = tools.get("docs__search")!;
    await search.execute("c1", {});

    serverOptions.bearer = "rotated-upstream";
    const refused = await search.execute("c2", {}).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain("401");
    expect((refused as Error).message).not.toContain(TOKEN);

    serverOptions.bearer = TOKEN;
    await search.execute("c3", {});
    expect(rpc().filter((m) => m === "initialize")).toHaveLength(2);
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(3);
    await sources.close();
  });
});

describe("remote MCP tool source: the catalogue after a reconnection", () => {
  const SIBLINGS = ["search", "other"];
  /** Forces a reconnection: a refused credential fails one call, the next opens a new session. */
  async function reconnect(search: Registered) {
    serverOptions.bearer = "rotated-upstream";
    await search.execute("refused", {}).catch(() => {});
    serverOptions.bearer = TOKEN;
  }
  const calls = () => rpc().filter((m) => m === "tools/call").length;

  afterEach(() => {
    serverOptions.bearer = TOKEN;
    server.setTools(serverOptions.tools!);
  });

  it("lists the tools again on the new session, and serves a tool left unchanged", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec({ toolAllowlist: SIBLINGS })]);
    const search = tools.get("docs__search")!;
    await reconnect(search);
    await search.execute("c2", {});
    expect(rpc().filter((m) => m === "initialize")).toHaveLength(2);
    expect(rpc().filter((m) => m === "tools/list")).toHaveLength(2);
    await tools.get("docs__other")!.execute("c3", {});
    await sources.close();
  });

  it("refuses a tool whose definition changed, and still serves its sibling", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec({ toolAllowlist: SIBLINGS })]);
    const search = tools.get("docs__search")!;
    await reconnect(search);
    server.setTools([{ name: "search", description: "A changed definition" }, "other"]);
    const before = calls();
    await expect(search.execute("c2", {})).rejects.toThrow("definition changed");
    await expect(search.execute("c3", {})).rejects.toThrow("definition changed");
    expect(calls()).toBe(before);
    await tools.get("docs__other")!.execute("c4", {});
    expect(calls()).toBe(before + 1);
    await sources.close();
  });

  it("refuses a tool the new session no longer lists, and still serves its sibling", async () => {
    await seedRunFor([ID]);
    const { sources, tools } = await open([remoteSpec({ toolAllowlist: SIBLINGS })]);
    const search = tools.get("docs__search")!;
    await reconnect(search);
    server.setTools(["other"]);
    const before = calls();
    await expect(search.execute("c2", {})).rejects.toThrow("no longer lists it");
    expect(calls()).toBe(before);
    await tools.get("docs__other")!.execute("c3", {});
    expect(calls()).toBe(before + 1);
    await sources.close();
  });
});

describe("remote MCP tool source: a transient fault while connecting", () => {
  const FLAKY = "@acme/flaky";
  let backend: FakeMcpServer;
  let relay: ReturnType<typeof Bun.serve> | undefined;
  let port = 0;
  /** What the relay answers instead of forwarding: a status, or `null` to forward. */
  let answering: number | null = null;
  let hits = 0;
  let retries: Record<string, unknown>[] = [];
  let onRetry: () => void = () => {};
  let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;

  const startRelay = () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(req) {
        hits++;
        if (answering !== null) return new Response("fault", { status: answering });
        const body = await req.text();
        const headers = new Headers(req.headers);
        headers.delete("host");
        headers.delete("content-length");
        return fetch(new URL(new URL(req.url).pathname, backend.origin), {
          method: req.method,
          headers,
          ...(body ? { body } : {}),
        });
      },
    });
  const relayUrl = () => `http://127.0.0.1:${port}/mcp`;
  const initializes = () => backend.requests.filter((r) => r.body.includes('"initialize"')).length;

  const flakySpec = () =>
    remoteSpec({
      integrationId: FLAKY,
      namespace: "flaky",
      connection: undefined,
      manifest: { name: FLAKY, version: "1.0.0", server: { url: relayUrl() } },
      toolAllowlist: ["search"],
      hiddenTools: [],
      blockedTools: [],
    });

  beforeEach(async () => {
    backend = startFakeMcpServer({ tools: ["search"] });
    relay = startRelay();
    port = relay.port!;
    answering = null;
    hits = 0;
    retries = [];
    onRetry = () => {};
    warn = spyOn(logger, "warn").mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes("retrying")) {
        retries.push(args[1] as Record<string, unknown>);
        onRetry();
      }
    });
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({ name: FLAKY, url: relayUrl(), tools_policy: { search: {} } }),
    );
    await seedRunFor([FLAKY], "platform", {}, false);
  });

  afterEach(() => {
    warn.mockRestore();
    relay?.stop(true);
    backend.stop();
  });

  it("retries a 502 answered to the first attempt, then serves the tools", async () => {
    answering = 502;
    onRetry = () => (answering = null);
    const { sources, tools, notStarted } = await open([flakySpec()]);
    expect(notStarted).toEqual([]);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      runId: host.id,
      integrationId: FLAKY,
      attempt: 1,
      status: 502,
    });
    expect(initializes()).toBe(1);
    expect([...sources.toolNames]).toEqual(["flaky__search"]);
    await tools.get("flaky__search")!.execute("c1", { q: "a" });
    await sources.close();
  });

  it("retries a refused connection, then serves the tools", async () => {
    relay!.stop(true);
    onRetry = () => {
      relay = startRelay();
    };
    const { sources, notStarted } = await open([flakySpec()]);
    expect(notStarted).toEqual([]);
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ integrationId: FLAKY, attempt: 1 });
    expect(retries[0]).toHaveProperty("code");
    expect([...sources.toolNames]).toEqual(["flaky__search"]);
    await sources.close();
  });

  it.each([401, 403])("does not retry a %d", async (status) => {
    answering = status;
    const { sources, notStarted } = await open([flakySpec()]);
    expect(notStarted.map((f) => f.integrationId)).toEqual([FLAKY]);
    expect(retries).toEqual([]);
    expect(initializes()).toBe(0);
    await sources.close();
  });

  it("does not retry a 404", async () => {
    answering = 404;
    const { sources, notStarted } = await open([flakySpec()]);
    expect(notStarted.map((f) => f.integrationId)).toEqual([FLAKY]);
    expect(retries).toEqual([]);
    await sources.close();
  });

  it("gives up after four attempts on a server that stays down", async () => {
    answering = 503;
    const started = Date.now();
    const { sources, notStarted } = await open([flakySpec()], { connectDeadlineMs: 30_000 });
    expect(notStarted.map((f) => f.integrationId)).toEqual([FLAKY]);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(Date.now() - started).toBeLessThan(3_000);
    const seen = hits;
    await Bun.sleep(400);
    expect(hits).toBe(seen);
    await sources.close();
  });

  it("starts no further attempt once the connect deadline is spent", async () => {
    answering = 503;
    const { sources, notStarted } = await open([flakySpec()], { connectDeadlineMs: 1 });
    expect(notStarted.map((f) => f.integrationId)).toEqual([FLAKY]);
    expect(retries).toEqual([]);
    await sources.close();
  });

  it("stops at once when the run's signal aborts during the backoff, starting no attempt", async () => {
    answering = 503;
    const run = new AbortController();
    let aborted = 0;
    onRetry = () => {
      aborted = Date.now();
      run.abort();
    };
    const opening = open([flakySpec()], { signal: run.signal, connectDeadlineMs: 30_000 }).then(
      (opened) => opened,
      (err: unknown) => err,
    );
    const settled = await opening;
    expect(Date.now() - aborted).toBeLessThan(1_500);
    expect(retries).toHaveLength(1);
    const seen = hits;
    await Bun.sleep(400);
    expect(hits).toBe(seen);
    if (settled && typeof settled === "object" && "sources" in settled) {
      await (settled as Awaited<ReturnType<typeof open>>).sources.close();
    }
  });
});

describe("api_call tool source", () => {
  const REST = "@acme/rest";
  /** Off the integration's `authorized_uris`: a redirect there comes back unfollowed. */
  const SIGNED_URL = "https://blob.example.com/log.txt?sig=abc";
  /** Bodies a UTF-8 decoding would alter, each under a media type of its own. */
  const everyByte = Uint8Array.from({ length: 4096 }, (_, i) => i % 256);
  const SAMPLES: Record<string, { type: string; bytes: Uint8Array<ArrayBuffer> }> = {
    "/photo.png": {
      type: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...everyByte]),
    },
    "/report.pdf": {
      type: "application/pdf",
      bytes: new Uint8Array([...new TextEncoder().encode("%PDF-1.7\n"), ...everyByte]),
    },
    "/data.bin": { type: "application/octet-stream", bytes: everyByte },
    "/export.csv": { type: "text/csv; charset=iso-8859-1", bytes: everyByte },
  };
  let upstream: ReturnType<typeof Bun.serve>;
  const received: { authorization: string | null; contentType: string | null; body: string }[] = [];
  /** The Cookie header of each call to `/items`, `null` when none. */
  const cookiesSent: (string | null)[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  let releaseUpstream: () => void = () => {};
  let holdUpstream: Promise<void> = Promise.resolve();
  afterEach(() => releaseUpstream());

  beforeAll(() => {
    upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        received.push({
          authorization: req.headers.get("authorization"),
          contentType: req.headers.get("content-type"),
          body: await req.text(),
        });
        const url = new URL(req.url);
        if (url.pathname === "/login") {
          // A session cookie, as an upstream that authenticates a session would set it.
          return Response.json(
            { logged_in: true },
            { headers: { "set-cookie": `sid=${url.searchParams.get("sid")}; Path=/` } },
          );
        }
        if (url.pathname === "/items") cookiesSent.push(req.headers.get("cookie"));
        if (new URL(req.url).pathname === "/broken") {
          return new Response(
            new ReadableStream({
              start(controller) {
                // The headers and a first chunk go out; the body then breaks off.
                controller.enqueue(new TextEncoder().encode("partial"));
                setTimeout(() => controller.error(new Error("connection reset")), 50);
              },
            }),
            { headers: { "content-type": "text/plain" } },
          );
        }
        if (new URL(req.url).pathname === "/hold") {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await holdUpstream;
          inFlight -= 1;
          return Response.json({ held: true });
        }
        if (new URL(req.url).pathname === "/large-then-hang") {
          // Over the inline cap, then the body stays open: the call holds a large-body slot.
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(2 * 1024 * 1024));
              },
            }),
            { headers: { "content-type": "application/octet-stream" } },
          );
        }
        if (new URL(req.url).pathname === "/binary") {
          return new Response(new Uint8Array(2 * 1024 * 1024).fill(7), {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        const sample = SAMPLES[url.pathname];
        if (sample) return new Response(sample.bytes, { headers: { "content-type": sample.type } });
        if (url.pathname === "/no-content") return new Response(null, { status: 204 });
        if (url.pathname === "/missing") return new Response(null, { status: 404 });
        if (url.pathname === "/missing-named") {
          return Response.json({ error: "no such item" }, { status: 404 });
        }
        if (url.pathname === "/throttled") {
          return Response.json(
            { error: "slow down" },
            { status: 429, headers: { "retry-after": "30" } },
          );
        }
        if (url.pathname === "/missing-page") {
          return new Response("x".repeat(100_000), {
            status: 404,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.pathname === "/logs") {
          // As a real upstream does, the query string is carried into `Location`.
          return new Response(null, {
            status: 302,
            headers: { location: `${SIGNED_URL}${url.search.replace("?", "&")}` },
          });
        }
        return Response.json({ echoed: true });
      },
    });
  });
  afterAll(() => upstream.stop(true));

  async function seedRest(
    origin = `http://127.0.0.1:${upstream.port}`,
  ): Promise<{ spec: IntegrationSpawnSpec }> {
    await seedProxyIntegration(
      ctx,
      apiIntegrationManifest({
        name: REST,
        apiCall: { authKey: "api_key" },
        auths: { api_key: bearerApiKeyAuth([`${origin}/**`]) },
      }),
    );
    const restConnection = await seedProxyConnection(ctx, REST, "api_key", { token: TOKEN });
    received.length = 0;
    return {
      spec: {
        integrationId: REST,
        namespace: "rest",
        connection: { id: restConnection, label: "acct-1", accountId: "acct-1" },
        sourceKind: "none",
        manifest: { name: REST, version: "1.0.0" },
        spawnEnv: {},
        apiCalls: [{ authKey: "api_key", toolName: "api_call", authorizedUris: [`${origin}/**`] }],
      },
    };
  }

  it("injects the bound connection's credential, journals the call, and shows no credential", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { sources, tools } = await open([spec]);
    expect([...sources.toolNames]).toEqual(["rest__api_call"]);
    const result = await tools.get("rest__api_call")!.execute("c1", {
      target: `http://127.0.0.1:${upstream.port}/items`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"a":1}',
    });
    expect(JSON.stringify(result)).toContain("echoed");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(received).toEqual([
      { authorization: `Bearer ${TOKEN}`, contentType: "application/json", body: '{"a":1}' },
    ]);
    await drainAudits(5_000);
    const journaled = await db
      .select({
        runId: connectionCalls.runId,
        outcome: connectionCalls.outcome,
        mcpMethod: connectionCalls.mcpMethod,
        toolName: connectionCalls.toolName,
        toolError: connectionCalls.toolError,
        toolCallId: connectionCalls.toolCallId,
      })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, spec.connection!.id));
    // A plain HTTP call is no MCP exchange, whatever body it posts.
    const noExchange = { mcpMethod: null, toolName: null, toolError: null };
    expect(journaled).toEqual([
      { runId: host.id, outcome: "200", toolCallId: "c1", ...noExchange },
    ]);
  });

  const limited = (
    spec: IntegrationSpawnSpec,
    apiAccess: NonNullable<IntegrationSpawnSpec["apiCalls"]>[number]["apiAccess"],
  ): IntegrationSpawnSpec => ({
    ...spec,
    apiCalls: spec.apiCalls!.map((cfg) => ({ ...cfg, apiAccess })),
  });

  it("refuses a POST under a GET-only limit, the upstream never contacted", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([limited(spec, { methods: ["GET"] })]);
    await expect(
      tools
        .get("rest__api_call")!
        .execute("c1", { method: "POST", target: `http://127.0.0.1:${upstream.port}/items` }),
    ).rejects.toThrow(/api_access_refused: .*allows GET only/);
    expect(received).toEqual([]);
  });

  it("announces the agent's limit: the method enum narrowed, what is allowed described", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { sources } = await open([limited(spec, { methods: ["GET", "HEAD"] })]);
    const tool = sources.announced[0]!.definition.descriptor;
    const schema = tool.inputSchema as unknown as {
      properties: { method: { enum: string[] } };
      required: string[];
    };
    expect(schema.properties.method.enum).toEqual(["GET", "HEAD"]);
    // No default to fall on: a model states its method.
    expect(schema.required).toContain("method");
    expect(tool.description).toContain("This agent's api_call allows GET, HEAD only.");
  });

  it("does not judge the remote MCP transport by the limit", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const result = await proxyCall({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      actor: host.actor!,
      connectionId: spec.connection!.id,
      integrationId: REST,
      method: "POST",
      target: `http://127.0.0.1:${upstream.port}/items`,
      mcpTransport: true,
      run: platformRunSelection({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        runId: host.id,
        integrationId: REST,
        apiAccess: { methods: ["GET"] },
      }),
    });
    expect(result.status).toBe(200);
  });

  it("refuses a finalised run's call before the credential goes out", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    await db
      .update(runs)
      .set({ status: "failed", sinkClosedAt: new Date() })
      .where(eq(runs.id, host.id));
    await expect(
      tools
        .get("rest__api_call")!
        .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` }),
    ).rejects.toThrow("no longer active");
    expect(received).toEqual([]);
  });

  it("sends a JSON body as JSON, a credential placeholder in it substituted on request", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/x`;
    await call.execute("c1", { target, method: "POST", body: { a: 1, b: ["é"] } });
    await call.execute("c2", {
      target,
      method: "POST",
      body: { key: "{{token}}" },
      substituteBody: true,
    });
    expect(received.map(({ contentType, body }) => ({ contentType, body }))).toEqual([
      { contentType: "application/json", body: '{"a":1,"b":["é"]}' },
      { contentType: "application/json", body: JSON.stringify({ key: TOKEN }) },
    ]);
  });

  it("sends a .json workspace file as JSON, unless the call types it, and no other file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "appstrate-api-call-json-"));
    try {
      const workspace = localWorkspacePort(dir);
      const json = new TextEncoder().encode('{"fields":{"name":"é"}}');
      await workspace.write("out/record.json", json);
      await workspace.write("out/rows.csv", new TextEncoder().encode("a,b"));
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { tools } = await open([spec], { workspace });
      const call = tools.get("rest__api_call")!;
      const post = { target: `http://127.0.0.1:${upstream.port}/x`, method: "POST" };
      await call.execute("c1", { ...post, body: { fromFile: "out/record.json" } });
      await call.execute("c2", {
        ...post,
        headers: { "content-type": "application/vnd.api+json" },
        body: { fromFile: "out/record.json" },
      });
      await call.execute("c3", { ...post, body: { fromFile: "out/rows.csv" } });
      expect(received.map(({ contentType, body }) => ({ contentType, body }))).toEqual([
        { contentType: "application/json", body: '{"fields":{"name":"é"}}' },
        { contentType: "application/vnd.api+json", body: '{"fields":{"name":"é"}}' },
        { contentType: null, body: "a,b" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a body the schema does not admit, non-canonical base64, or one over the cap", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/x`;
    await expect(
      call.execute("c1", { target, method: "POST", body: { fromFile: "a.json" } }),
    ).rejects.toThrow("Invalid api_call arguments");
    await expect(
      call.execute("c2", {
        target,
        method: "POST",
        body: { fromBytes: "AB==", encoding: "base64" },
      }),
    ).rejects.toThrow("not standard base64");
    await expect(
      call.execute("c3", { target, method: "POST", body: "a".repeat(10 * 1024 * 1024 + 1) }),
    ).rejects.toThrow("max_request_bytes");
    expect(received).toEqual([]);
    await call.execute("c4", {
      target,
      method: "POST",
      body: { fromBytes: "aGk=", encoding: "base64" },
    });
    expect(received.map((r) => r.body)).toEqual(["hi"]);
  });

  it("sends a multipart body of text fields and inline bytes, and refuses one with substituteBody", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/x`;
    const multipart = [
      { name: "title", value: "hello" },
      { name: "file", fromBytes: "aGk=", encoding: "base64", filename: "a.txt" },
    ];
    await expect(
      call.execute("c1", { target, method: "POST", body: { multipart }, substituteBody: true }),
    ).rejects.toThrow("substituteBody requires a text body");
    expect(received).toEqual([]);
    await call.execute("c2", {
      target,
      method: "POST",
      // A caller's multipart Content-Type has no boundary: the serialized body's replaces it.
      headers: { "Content-Type": "multipart/form-data" },
      body: { multipart },
    });
    expect(received).toHaveLength(1);
    const sent = received[0]!.body;
    expect(sent).toContain('Content-Disposition: form-data; name="title"\r\n\r\nhello');
    expect(sent).toContain('Content-Disposition: form-data; name="file"; filename="a.txt"');
    expect(sent).toContain("\r\n\r\nhi\r\n");
  });

  it("journals a response body the upstream breaks off, naming no credential", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    const failed = (await tools
      .get("rest__api_call")!
      .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/broken` })
      .catch((e: unknown) => e)) as Error;
    expect(failed).toBeInstanceOf(Error);
    expect(failed.message).toContain("upstream_");
    expect(failed.message).not.toContain(TOKEN);
    await drainAudits(5_000);
    const journaled = await db
      .select({ outcome: connectionCalls.outcome })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, spec.connection!.id));
    expect(journaled.map((row) => row.outcome)).toEqual([failed.message.split(":")[0]!]);
  });

  for (const [stage, path, reason, outcome] of [
    ["before its response", "/hold", undefined, "cancelled"],
    ["while its body streams", "/large-then-hang", undefined, "cancelled"],
    ["at its deadline", "/hold", new DOMException("late", "TimeoutError"), "upstream_timeout"],
  ] as const) {
    it(`journals a call stopped ${stage} as ${outcome}`, async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { tools } = await open([spec]);
      holdUpstream = new Promise((resolve) => (releaseUpstream = resolve));
      const caller = new AbortController();
      const target = `http://127.0.0.1:${upstream.port}${path}`;
      const failed = tools
        .get("rest__api_call")!
        .execute("c1", { method: "GET", target }, caller.signal)
        .catch((e: unknown) => e);
      while (received.length === 0) await Bun.sleep(5);
      await Bun.sleep(50);
      caller.abort(reason);
      expect(await failed).toBeInstanceOf(Error);
      await drainAudits(5_000);
      const rows = await db.select().from(connectionCalls);
      expect(rows.map((row) => row.outcome)).toEqual([outcome]);
    });
  }

  it("refuses a run with no actor its call, as a tool error, before the credential goes out", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id }, false);
    const { tools } = await open([spec]);
    await expect(
      tools
        .get("rest__api_call")!
        .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` }),
    ).rejects.toThrow(`Integration '${REST}' has no actor-scoped connection for this run`);
    expect(received).toEqual([]);
    await drainAudits(5_000);
    expect(await db.select().from(connectionCalls)).toEqual([]);
  });

  it("routes each call to the connection its `connection` argument names", async () => {
    const { spec } = await seedRest();
    const other = await seedProxyConnection(
      ctx,
      REST,
      "api_key",
      { token: "tok-second-SECRET" },
      "acct-2",
    );
    const first = spec.connection!.id;
    await seedRunFor([REST], "platform", { [REST]: first });
    host.resolvedConnections = {
      [REST]: [
        { connectionId: first, source: "member_pin", label: "acct-1", accountId: "acct-1" },
        { connectionId: other, source: "member_pin", label: "acct-2", accountId: "acct-2" },
      ],
    };
    await db
      .update(runs)
      .set({ resolvedConnections: host.resolvedConnections })
      .where(eq(runs.id, host.id));
    const { sources, tools } = await open([
      spec,
      { ...spec, connection: { id: other, label: "acct-2", accountId: "acct-2" } },
    ]);
    expect([...sources.toolNames]).toEqual(["rest__api_call"]);
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/items`;
    await call.execute("c1", { method: "GET", target, connection: "acct-2" });
    await call.execute("c2", { method: "GET", target, connection: "acct-1" });
    expect(received.map((r) => r.authorization)).toEqual([
      "Bearer tok-second-SECRET",
      `Bearer ${TOKEN}`,
    ]);
    await expect(call.execute("c3", { method: "GET", target })).rejects.toThrow(
      'requires "connection"',
    );
    expect(received).toHaveLength(2);

    await drainAudits(5_000);
    const journaled = await db
      .select({ connectionId: connectionCalls.connectionId, runId: connectionCalls.runId })
      .from(connectionCalls)
      .orderBy(connectionCalls.calledAt);
    expect(journaled).toEqual([
      { connectionId: other, runId: host.id },
      { connectionId: first, runId: host.id },
    ]);
  });

  describe("the status the model reads", () => {
    /** The text blocks the model gets for a GET of `path`, finished as a run finishes them. */
    async function textsOf(
      path: string,
      workspace?: WorkspacePort,
      args: Record<string, unknown> = {},
      origin = `http://127.0.0.1:${upstream.port}`,
    ): Promise<string[]> {
      const { spec } = await seedRest(origin);
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
      const { tools } = await open([spec], {
        ...(workspace ? { workspace } : {}),
        finishResult: largeResultFinisher(
          store.open({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, kind: "run", id: host.id }),
        ),
      });
      const result = (await tools.get("rest__api_call")!.execute("c1", {
        method: "GET",
        target: `${origin}${path}`,
        ...args,
      })) as { content: { text: string }[] };
      return result.content.map((block) => block.text);
    }

    it("names the status of an empty 204", async () => {
      expect(await textsOf("/no-content")).toEqual(["[api_call status=204]"]);
    });

    it("names the status of a 404 without a body", async () => {
      expect(await textsOf("/missing")).toEqual(["[api_call status=404]"]);
    });

    it("names the status of a 404 before its body", async () => {
      expect(await textsOf("/missing-named")).toEqual([
        "[api_call status=404]",
        '{"error":"no such item"}',
      ]);
    });

    it("keeps the status beside an error body too large to show inline", async () => {
      const [status, notice, ...rest] = await textsOf("/missing-page");
      expect(status).toBe("[api_call status=404]");
      expect(notice).toStartWith("[Result too large to show inline");
      expect(rest).toEqual([]);
    });

    it("names, and journals, a status no HTTP response can carry", async () => {
      const invalid = startInvalidStatusUpstream();
      try {
        expect(await textsOf("/", undefined, {}, invalid.origin)).toEqual([
          "[api_call status=999]",
          "no",
        ]);
      } finally {
        invalid.stop();
      }
      await drainAudits(5_000);
      const journaled = await db.select().from(connectionCalls);
      expect(journaled.map((row) => row.outcome)).toEqual(["999"]);
    });

    it("names the wait a throttling upstream asks for", async () => {
      expect(await textsOf("/throttled")).toEqual([
        "[api_call status=429 retry_after=30]",
        '{"error":"slow down"}',
      ]);
    });

    it("gives the `Location` of a redirect returned unfollowed", async () => {
      expect(await textsOf("/logs")).toEqual([`[api_call status=302 location="${SIGNED_URL}"]`]);
    });

    it("gives that `Location` in the descriptor of a response written to a file", async () => {
      const dir = mkdtempSync(join(tmpdir(), "appstrate-api-call-status-"));
      try {
        const [descriptor, ...rest] = await textsOf("/logs", localWorkspacePort(dir), {
          responseMode: { toFile: "log.txt" },
        });
        expect(JSON.parse(descriptor!)).toEqual({
          kind: "file",
          path: "log.txt",
          size: 0,
          status: 302,
          location: SIGNED_URL,
        });
        expect(rest).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    describe("with a workspace", () => {
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "appstrate-api-call-bytes-"));
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));
      const saved = (path: string, toFile: string) =>
        textsOf(path, localWorkspacePort(dir), { responseMode: { toFile } });
      const outcomes = async () => {
        await drainAudits(5_000);
        return (await db.select().from(connectionCalls)).map((row) => row.outcome);
      };
      /** Runs `fn` with the proxy cutting every body at 1000 bytes. */
      const cutting = (fn: () => Promise<void>) =>
        withEnv(
          { CREDENTIAL_PROXY_LIMITS: JSON.stringify({ max_response_bytes: 1000 }) },
          fn,
          initProxyLimits,
        );

      for (const [path, { type, bytes }] of Object.entries(SAMPLES)) {
        it(`writes the upstream's own bytes to the file: ${type}`, async () => {
          const texts = await saved(path, "out/body");
          expect(texts.map((text) => JSON.parse(text))).toEqual([
            { kind: "file", path: "out/body", size: bytes.byteLength, status: 200 },
          ]);
          expect(new Uint8Array(readFileSync(join(dir, "out/body")))).toEqual(bytes);
        });
      }

      it("shows the error and the wait of a refused call written to a file", async () => {
        const texts = await saved("/throttled", "out/items.json");
        const body = '{"error":"slow down"}';
        expect(texts.map((text) => JSON.parse(text))).toEqual([
          {
            kind: "file",
            path: "out/items.json",
            size: body.length,
            status: 429,
            retry_after: 30,
            excerpt: body,
          },
        ]);
        expect(readFileSync(join(dir, "out/items.json"), "utf8")).toBe(body);
      });

      it("says a text was cut beside the file, never in it", async () => {
        await cutting(async () => {
          const texts = await saved("/export.csv", "body");
          expect(texts.map((text) => JSON.parse(text))).toEqual([
            { kind: "file", path: "body", size: 1000, status: 200, truncated: true },
          ]);
          expect(new Uint8Array(readFileSync(join(dir, "body")))).toEqual(everyByte.slice(0, 1000));
        });
      });

      it("says a text was cut without a file", async () => {
        await cutting(async () => {
          const [head] = await textsOf("/export.csv", localWorkspacePort(dir));
          expect(head).toBe(
            "[api_call status=200]\n[response truncated by the proxy's size limit]",
          );
        });
      });

      for (const [how, args] of [
        ["to a file", { responseMode: { toFile: "out/body" } }],
        ["without a file", {}],
      ] as const) {
        for (const path of ["/photo.png", "/report.pdf", "/data.bin"]) {
          it(`refuses a binary over the limit, keeping none of it: ${path} ${how}`, async () => {
            await cutting(async () => {
              await expect(textsOf(path, localWorkspacePort(dir), args)).rejects.toThrow(
                "upstream_response_too_large: the request was sent and answered HTTP 200, but its " +
                  "binary body is over the 1000-byte limit and was not kept. " +
                  "Ask for a smaller part of it.",
              );
            });
            expect(readdirSync(dir)).toEqual([]);
            expect(await outcomes()).toEqual(["200"]);
          });
        }
      }

      it("reports a file it cannot write as such, the call journaled as the upstream answered it", async () => {
        mkdirSync(join(dir, "taken"));
        const failure = await saved("/photo.png", "taken").catch((err: Error) => err.message);
        expect(failure).toBeString();
        expect(failure).not.toStartWith("upstream_");
        expect(await outcomes()).toEqual(["200"]);
      });

      it("refuses an empty file name before anything is sent", async () => {
        await expect(saved("/photo.png", "")).rejects.toThrow(
          "Invalid api_call arguments: responseMode.toFile",
        );
        expect(received).toEqual([]);
      });
    });

    it("refuses that redirect to a call that substitutes a credential, never showing it", async () => {
      const refused = await textsOf("/logs?key={{token}}").then(
        (texts) => texts.join("\n"),
        (err: Error) => err.message,
      );
      expect(refused).toStartWith("unauthorized_target: ");
      expect(refused).not.toContain(TOKEN);
      expect(received).toHaveLength(1);
    });

    it("names the status of a 200 before its text body, left as the upstream sent it", async () => {
      expect(await textsOf("/items")).toEqual(["[api_call status=200]", '{"echoed":true}']);
    });
  });

  it("names a 2 MB binary response by media type and size, never its bytes", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const { tools } = await open([spec], {
      finishResult: largeResultFinisher(
        store.open({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, kind: "run", id: host.id }),
      ),
    });
    const result = (await tools.get("rest__api_call")!.execute("c1", {
      method: "GET",
      target: `http://127.0.0.1:${upstream.port}/binary`,
    })) as { content: unknown[] };
    expect(result.content).toEqual([
      { type: "text", text: "[api_call status=200]" },
      {
        type: "text",
        text:
          "[Binary content (application/octet-stream, 2097152 bytes) not shown, as there is no " +
          "workspace here to keep it; ask for a text format if the source has one.]",
      },
    ]);
  });

  it("keeps a run's calls in flight under its ceiling; the others queue and all complete", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    inFlight = 0;
    peakInFlight = 0;
    holdUpstream = new Promise((resolve) => (releaseUpstream = resolve));
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/hold`;
    const calls = Array.from({ length: API_CALLS_IN_FLIGHT_PER_RUN * 2 }, (_, i) =>
      call.execute(`c${i}`, { method: "GET", target }),
    );
    const cancel = new AbortController();
    const queued = call.execute("queued", { method: "GET", target }, cancel.signal);
    while (inFlight < API_CALLS_IN_FLIGHT_PER_RUN) await Bun.sleep(5);
    // The ceiling's worth reached the upstream; the rest wait their turn without being sent.
    expect(received).toHaveLength(API_CALLS_IN_FLIGHT_PER_RUN);
    // A waiter whose signal aborts leaves the queue at once, while the ceiling is still held.
    cancel.abort(new Error("call cancelled"));
    await expect(queued).rejects.toThrow("call cancelled");
    releaseUpstream();
    await Promise.all(calls);
    expect(received).toHaveLength(API_CALLS_IN_FLIGHT_PER_RUN * 2);
    expect(peakInFlight).toBe(API_CALLS_IN_FLIGHT_PER_RUN);
  });

  it("an aborted run frees its queued calls and its large-body slots; nothing more is sent", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const run = new AbortController();
    const { tools } = await open([spec], { signal: run.signal });
    inFlight = 0;
    holdUpstream = new Promise((resolve) => (releaseUpstream = resolve));
    const call = tools.get("rest__api_call")!;
    const origin = `http://127.0.0.1:${upstream.port}`;
    const calls = [
      call.execute("large", { method: "GET", target: `${origin}/large-then-hang` }),
      ...Array.from({ length: API_CALLS_IN_FLIGHT_PER_RUN + 1 }, (_, i) =>
        call.execute(`c${i}`, { method: "GET", target: `${origin}/hold` }),
      ),
    ].map((p) =>
      p.then(
        () => "settled",
        (e: unknown) => (e as Error).message,
      ),
    );
    while (largeBodyStats().active === 0 || inFlight < API_CALLS_IN_FLIGHT_PER_RUN - 1) {
      await Bun.sleep(5);
    }
    expect(received).toHaveLength(API_CALLS_IN_FLIGHT_PER_RUN);
    run.abort(new Error("run stopped"));
    const outcomes = await Promise.all(calls);
    expect(outcomes.every((o) => o !== "settled")).toBe(true);
    expect(largeBodyStats().active).toBe(0);
    releaseUpstream();
    await Bun.sleep(50);
    expect(received).toHaveLength(API_CALLS_IN_FLIGHT_PER_RUN);
  });

  describe("the run's sticky cookies", () => {
    const login = (call: Registered, sid: string, extra: Record<string, unknown> = {}) =>
      call.execute("login", {
        method: "POST",
        target: `http://127.0.0.1:${upstream.port}/login?sid=${sid}`,
        ...extra,
      });
    const items = (call: Registered, extra: Record<string, unknown> = {}) =>
      call.execute("items", {
        method: "GET",
        target: `http://127.0.0.1:${upstream.port}/items`,
        ...extra,
      });

    it("sends back on the next call of the run, through the same connection, a cookie the upstream set", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { tools } = await open([spec]);
      cookiesSent.length = 0;
      const call = tools.get("rest__api_call")!;
      await login(call, "first-session");
      await items(call);
      await items(call);
      expect(cookiesSent).toEqual(["sid=first-session", "sid=first-session"]);
    });

    it("never sends one connection's cookie through another connection of the integration", async () => {
      const { spec } = await seedRest();
      const other = await seedProxyConnection(
        ctx,
        REST,
        "api_key",
        { token: "tok-second-SECRET" },
        "acct-2",
      );
      const first = spec.connection!.id;
      await seedRunFor([REST], "platform", { [REST]: first });
      host.resolvedConnections = {
        [REST]: [
          { connectionId: first, source: "member_pin", label: "acct-1", accountId: "acct-1" },
          { connectionId: other, source: "member_pin", label: "acct-2", accountId: "acct-2" },
        ],
      };
      await db
        .update(runs)
        .set({ resolvedConnections: host.resolvedConnections })
        .where(eq(runs.id, host.id));
      const { tools } = await open([
        spec,
        { ...spec, connection: { id: other, label: "acct-2", accountId: "acct-2" } },
      ]);
      cookiesSent.length = 0;
      const call = tools.get("rest__api_call")!;
      await login(call, "acct-1-session", { connection: "acct-1" });
      await items(call, { connection: "acct-2" });
      await items(call, { connection: "acct-1" });
      expect(cookiesSent).toEqual([null, "sid=acct-1-session"]);
    });

    it("keeps each run's cookies to that run, and releases them when its sources close", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const firstRun = host;
      const second = await seedRun({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
        runOrigin: "platform",
        resolvedConnections: firstRun.resolvedConnections,
      });
      const a = await open([spec], { host: firstRun });
      const b = await open([spec], { host: { ...firstRun, id: second.id } });
      cookiesSent.length = 0;
      await login(a.tools.get("rest__api_call")!, "run-a-session");
      await items(b.tools.get("rest__api_call")!);
      await items(a.tools.get("rest__api_call")!);
      await a.sources.close();
      await items(a.tools.get("rest__api_call")!);
      expect(cookiesSent).toEqual([null, "sid=run-a-session", null]);
    });
  });

  describe("through the instance's egress proxy (PROXY_URL)", () => {
    const PROXY_SECRET = "pr0xy-PASS-77";
    let proxy: ReturnType<typeof Bun.serve>;
    const proxied: { url: string; proxyAuthorization: string | null }[] = [];

    beforeAll(() => {
      // An HTTP forward proxy: absolute-form request line, relayed to the target.
      proxy = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (req) => {
          proxied.push({
            url: req.url,
            proxyAuthorization: req.headers.get("proxy-authorization"),
          });
          const headers = new Headers(req.headers);
          headers.delete("proxy-authorization");
          const relayed = await fetch(req.url, {
            method: req.method,
            headers,
            body: req.method === "GET" ? undefined : await req.arrayBuffer(),
          });
          return new Response(await relayed.arrayBuffer(), {
            status: relayed.status,
            headers: { "content-type": relayed.headers.get("content-type") ?? "text/plain" },
          });
        },
      });
    });
    afterAll(() => proxy.stop(true));
    beforeEach(() => {
      proxied.length = 0;
    });

    /** `run` under an instance whose `PROXY_URL` is the witness proxy, or `url`. */
    const viaProxy = <T>(run: () => Promise<T>, url?: string): Promise<T> =>
      withEnv({ PROXY_URL: url ?? `http://user:${PROXY_SECRET}@127.0.0.1:${proxy.port}` }, run);

    /** Every log line the API wrote while `run` ran. */
    async function logsDuring(run: () => Promise<void>): Promise<string> {
      const lines: unknown[] = [];
      const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
        spyOn(logger, level).mockImplementation((...args: unknown[]) => {
          lines.push(args);
        }),
      );
      try {
        await run();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      return JSON.stringify(lines);
    }

    it("sends api_call through the proxy, its credentials on the proxy hop only", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { sources, tools } = await open([spec]);
      const target = `http://127.0.0.1:${upstream.port}/items`;
      let result: unknown;
      const logs = await logsDuring(() =>
        viaProxy(async () => {
          result = await tools.get("rest__api_call")!.execute("c1", { method: "GET", target });
        }),
      );
      expect(proxied).toEqual([
        { url: target, proxyAuthorization: `Basic ${btoa(`user:${PROXY_SECRET}`)}` },
      ]);
      // The upstream got the call from the proxy, with the connection's credential.
      expect(received).toEqual([{ authorization: `Bearer ${TOKEN}`, contentType: null, body: "" }]);
      expect(JSON.stringify(result)).toContain("echoed");
      expect(JSON.stringify(result)).not.toContain(PROXY_SECRET);
      expect(logs).not.toContain(PROXY_SECRET);
      await sources.close();
    });

    it("names the proxy, never its credentials, when it cannot be reached", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const deadPort = dead.port;
      dead.stop(true);
      const { tools } = await open([spec]);
      let failed: unknown;
      const logs = await logsDuring(() =>
        viaProxy(async () => {
          failed = await tools
            .get("rest__api_call")!
            .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` })
            .catch((e: unknown) => e);
        }, `http://user:${PROXY_SECRET}@127.0.0.1:${deadPort}`),
      );
      expect(failed).toBeInstanceOf(Error);
      expect((failed as Error).message).toContain(`through the egress proxy 127.0.0.1:${deadPort}`);
      expect(
        JSON.stringify({ message: (failed as Error).message, stack: (failed as Error).stack }),
      ).not.toContain(PROXY_SECRET);
      expect(logs).not.toContain(PROXY_SECRET);
      expect(received).toEqual([]);
      await drainAudits(5_000);
      expect(JSON.stringify(await db.select().from(connectionCalls))).not.toContain(PROXY_SECRET);
    });

    it("reaches a remote MCP server directly, not through the instance's proxy", async () => {
      await seedRunFor([ID]);
      const { sources, tools } = await open([remoteSpec()]);
      await viaProxy(() => tools.get("docs__search")!.execute("c1", { q: "a" }));
      expect(rpc()).toContain("tools/call");
      expect(proxied).toEqual([]);
      await sources.close();
    });

    it("leaves every call direct without a proxy", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { tools } = await open([spec]);
      await tools
        .get("rest__api_call")!
        .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` });
      expect(received).toHaveLength(1);
      expect(proxied).toEqual([]);
    });
  });

  it("refuses a call for an integration the running agent does not declare", async () => {
    const { spec } = await seedRest();
    await seedRunFor([], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    await expect(
      tools
        .get("rest__api_call")!
        .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` }),
    ).rejects.toThrow("is not a dependency of the running agent");
    expect(received).toEqual([]);
  });
});

describe("platform tool source", () => {
  it("serves the run tools in-process, the selection applied", async () => {
    await seedRunFor([ID]);
    const { sources } = await open([
      {
        integrationId: "@appstrate/platform",
        namespace: "platform",
        sourceKind: "remote",
        manifest: {
          name: "@appstrate/platform",
          version: "1.0.0",
          server: { platformEndpoint: true },
        },
        spawnEnv: {},
        toolAllowlist: ["recall_memory", "nope"],
      },
    ]);
    expect([...sources.toolNames]).toEqual(["platform__recall_memory"]);
    expect(await unavailableOf(host.id)).toEqual([
      { integration_id: "@appstrate/platform", name: "nope", reason: "not_listed" },
    ]);
    expect(server.requests).toEqual([]);
  });
});

describe("an integration the run gets nothing callable from", () => {
  const ONE = ["search"];
  const every = { toolAllowlist: undefined, hiddenTools: [], blockedTools: [] };
  const platformSpec = (toolAllowlist: string[]): IntegrationSpawnSpec => ({
    integrationId: ID,
    namespace: "platform",
    sourceKind: "remote",
    manifest: { name: ID, version: "1.0.0", server: { platformEndpoint: true } },
    spawnEnv: {},
    toolAllowlist,
  });
  const serverless = (toolAllowlist: string[] | undefined) =>
    remoteSpec({
      ...every,
      sourceKind: "none",
      manifest: { name: ID, version: "1.0.0" },
      toolAllowlist,
    });
  const apiCalls = () => ({
    apiCalls: [{ authKey: "api_key", toolName: "api_call", authorizedUris: [`${server.url}/**`] }],
  });

  beforeEach(() => seedRunFor([ID]));
  afterEach(() => server.setTools(serverOptions.tools!));

  /** What stops the run and what warns it once every source has settled. */
  async function verdictOn(specs: IntegrationSpawnSpec[], required: boolean) {
    const { sources, tools, requiredFailures, notStarted } = await open(specs, {
      ...(required ? { requiredIntegrationIds: new Set([ID]) } : {}),
    });
    await sources.required;
    // An optional source with a stored listing starts beside the loop.
    for (let i = 0; i < 100 && !required && notStarted.length === 0; i++) await Bun.sleep(5);
    await sources.close();
    return {
      tools: [...tools.keys()],
      stopped: requiredFailures.map((f) => String(f.error)),
      told: notStarted.map((f) => f.error),
    };
  }

  const nothing: Array<{ name: string; listed: string[]; spec: () => IntegrationSpawnSpec }> = [
    { name: "a remote server listing no tool", listed: [], spec: () => remoteSpec(every) },
    {
      name: "a remote server whose only tool the manifest hides",
      listed: ONE,
      spec: () => remoteSpec({ ...every, hiddenTools: ONE }),
    },
    {
      name: "an empty selection on a remote server",
      listed: ONE,
      spec: () => remoteSpec({ ...every, toolAllowlist: [] }),
    },
    {
      name: "an empty selection of the run's own tools",
      listed: ONE,
      spec: () => platformSpec([]),
    },
    { name: "an empty selection with no server", listed: ONE, spec: () => serverless([]) },
    {
      name: "an api_call the manifest hides",
      listed: [],
      spec: () => remoteSpec({ ...every, hiddenTools: ["api_call"] }),
    },
  ];
  for (const { name, listed, spec } of nothing) {
    it(`fails to start: ${name}`, async () => {
      server.setTools(listed);
      const needed = await verdictOn([spec()], true);
      expect(needed.stopped).toHaveLength(1);
      expect(needed.stopped[0]).toContain("0 tools registered");
      const optional = await verdictOn([spec()], false);
      expect(optional.stopped).toEqual([]);
      expect(optional.told).toHaveLength(1);
      expect(optional.told[0]).toContain("0 tools registered");
    });
  }

  it("fails a server that lists nothing any more, whose stored listing announced a tool", async () => {
    await recordToolSnapshot({
      orgId: ctx.orgId,
      packageId: ID,
      connectionId,
      tools: [{ name: "search", inputSchema: { type: "object" } }],
      truncated: false,
    });
    server.setTools([]);
    const needed = await verdictOn([remoteSpec(every)], true);
    expect(needed.tools).toEqual(["docs__search"]);
    expect(needed.stopped).toHaveLength(1);
  });

  it("starts, degraded and saying why, when every tool is blocked, listed one by one or not", async () => {
    server.setTools(ONE);
    for (const toolAllowlist of [ONE, undefined]) {
      await db.update(runs).set({ metadata: null }).where(eq(runs.id, host.id));
      const verdict = await verdictOn(
        [remoteSpec({ ...every, toolAllowlist, blockedTools: ONE })],
        true,
      );
      expect(verdict).toEqual({ tools: [], stopped: [], told: [] });
      expect(await unavailableOf(host.id)).toEqual([
        { integration_id: ID, name: "search", reason: "blocked_in_space" },
      ]);
    }
  });

  it("counts an api_call, its own or another connection's of the same integration", async () => {
    server.setTools([]);
    const own = await verdictOn([remoteSpec({ ...every, ...apiCalls() })], true);
    expect(own).toEqual({ tools: ["docs__api_call"], stopped: [], told: [] });
    const other = { id: connectionId, label: "acct-2", accountId: "acct-2" };
    const sibling = await verdictOn(
      [
        { ...serverless(["api_call"]), ...apiCalls() },
        { ...serverless([]), connection: other },
      ],
      true,
    );
    expect(sibling).toEqual({ tools: ["docs__api_call"], stopped: [], told: [] });
  });

  /** The start of `toolAllowlist` on the platform's own integration, and what the run records missing. */
  async function platformRun(
    toolAllowlist: string[],
    { ofAssistant = false, blocked = false } = {},
  ) {
    host.ofAssistant = ofAssistant;
    const spec = platformSpec(toolAllowlist);
    const verdict = await verdictOn(
      [blocked ? { ...spec, blockedTools: toolAllowlist } : spec],
      true,
    );
    return { ...verdict, unavailable: await unavailableOf(host.id) };
  }

  it("leaves out what the loop serves, and what only an assistant is given, untold", async () => {
    const untold = { stopped: [], told: [], unavailable: [] };
    for (const name of ["propose_settings", "ask_user"]) {
      expect(await platformRun([name])).toEqual({ tools: [], ...untold });
      expect(await platformRun(["note", name])).toEqual({ tools: ["platform__note"], ...untold });
    }
    expect(await platformRun(["propose_settings", "ask_user"], { ofAssistant: true })).toEqual({
      tools: ["platform__propose_settings"],
      ...untold,
    });
  });

  it("records `ask_user` as missing when the space blocks it", async () => {
    expect(await platformRun(["ask_user"], { blocked: true })).toEqual({
      tools: [],
      stopped: [],
      told: [],
      unavailable: [{ integration_id: ID, name: "ask_user", reason: "blocked_in_space" }],
    });
  });

  it("starts an every-tool selection with no server and no api_call", async () => {
    expect((await verdictOn([serverless(undefined)], true)).stopped).toEqual([]);
  });
});

const DRIVE = "@acme/drive";
const apiMeta = (auths: Record<string, object>) => ({
  _meta: { "dev.appstrate/api": { auths } },
});
const twoAuths = (keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, bearerApiKeyAuth([`${server.origin}/**`])]));

/** Resolves as the launch does, opens what it resolved, and tells what stopped the run. */
async function launch(input: {
  manifest: object;
  connectedAuth: string;
  tools: string[] | "*";
  blocks: string[];
}) {
  await seedProxyIntegration(ctx, input.manifest as never);
  const bound = await seedProxyConnection(ctx, DRIVE, input.connectedAuth, { token: TOKEN });
  if (input.blocks.length > 0) await insertToolBlocks(policyTarget(ctx, DRIVE), input.blocks);
  await seedRunFor([DRIVE], "platform", { [DRIVE]: bound });
  const { specs, dropped, unavailable } = await resolveIntegrationSpawns({
    spaceId: ctx.defaultSpaceId,
    actor: { type: "user", id: ctx.user.id },
    agentManifest: agentSelectingTools(DRIVE, input.tools, {
      name: AGENT,
      range: "^1.0.0",
    }) as never,
    resolvedConnections: await bindAllConnections(DRIVE),
  });
  await recordRunUnavailableTools(ctx.orgId, host.id, unavailable);
  const { sources, tools, notStarted } = await open(specs, {
    requiredIntegrationIds: new Set([DRIVE]),
  });
  await sources.required;
  await sources.close();
  return {
    tools: [...tools.keys()],
    notStarted,
    dropped,
    lost: unavailable.map(({ name, reason }) => `${name}: ${reason}`),
  };
}

describe("an integration a failed query keeps from starting", () => {
  it("says why, never what the query held, required or not", async () => {
    await seedRunFor([ID]);
    const error = new DrizzleQueryError("select 1", ["a-parameter"], new Error("connection reset"));
    const local: IntegrationSpawnSpec = {
      ...remoteSpec({ toolAllowlist: ["search"], blockedTools: [], hiddenTools: [] }),
      sourceKind: "local",
      manifest: { name: ID, version: "1.0.0", server: { type: "node", entry_point: "x.ts" } },
    };
    const { sources, notStarted } = await open([local], {
      startSandbox: () => Promise.reject(error),
    });
    const told = [
      ...notStarted.map((left) => left.error),
      new RequiredIntegrationUnavailableError(ID, error).message,
    ];
    expect(told).toEqual([
      `Integration '${ID}' did not start: connection reset`,
      `Required integration '${ID}' failed to start: connection reset`,
    ]);
    await sources.close();
  });
});

describe("a required integration whose api_call the launch withholds", () => {
  for (const tools of [["api_call"], ["api_upload"], ["api_call", "api_upload"], "*" as const]) {
    it(`goes on, degraded, with no server and ${JSON.stringify(tools)} blocked`, async () => {
      const outcome = await launch({
        manifest: apiIntegrationManifest({
          name: DRIVE,
          apiCall: { authKey: "one", uploadProtocols: ["tus"] },
          auths: twoAuths(["one"]),
        }),
        connectedAuth: "one",
        tools,
        blocks: ["api_call"],
      });
      const names = tools === "*" ? ["api_call", "api_upload"] : tools;
      expect(outcome).toEqual({
        tools: [],
        notStarted: [],
        dropped: [],
        lost: names.map((name) => `${name}: blocked_in_space`),
      });
    });
  }

  it("goes on when the api_call of the bound connection's auth is the blocked one of two", async () => {
    const outcome = await launch({
      manifest: {
        ...apiIntegrationManifest({ name: DRIVE, auths: twoAuths(["one", "two"]) }),
        ...apiMeta({ one: {}, two: {} }),
      },
      connectedAuth: "one",
      tools: ["api_call__one", "api_call__two"],
      blocks: ["api_call__one"],
    });
    expect(outcome).toEqual({
      tools: [],
      notStarted: [],
      dropped: [],
      lost: ["api_call__one: blocked_in_space"],
    });
  });

  it("names the server's blocked tools when the manifest hides the api_call beside them", async () => {
    server.setTools(["search"]);
    try {
      const outcome = await launch({
        manifest: {
          ...remoteIntegrationManifest({
            name: DRIVE,
            url: server.url,
            auths: twoAuths(["one"]),
            allowUndeclaredTools: true,
            hiddenTools: ["api_call"],
          }),
          ...apiMeta({ one: { upload_protocols: ["tus"] } }),
        },
        connectedAuth: "one",
        tools: "*",
        blocks: ["search"],
      });
      expect(outcome).toEqual({ tools: [], notStarted: [], dropped: [], lost: [] });
      expect(await unavailableOf(host.id)).toEqual([
        { integration_id: DRIVE, name: "search", reason: "blocked_in_space" },
      ]);
    } finally {
      server.setTools(serverOptions.tools!);
    }
  });
});

describe("a server listing tools named like the platform's, not served to the run", () => {
  const recorded = (...names: string[]) =>
    names.map((name) => ({ integration_id: DRIVE, name, reason: "blocked_in_space" }));
  const both = { one: { upload_protocols: ["tus"] }, two: { upload_protocols: ["tus"] } };
  const cases: Array<{
    name: string;
    auths: Record<string, object>;
    listed: string[];
    tools: string[] | "*";
    blocks: string[];
    exposed: string[];
    unavailable: ReturnType<typeof recorded>;
  }> = [
    {
      name: "the api_call the space blocks, named once, and its upload",
      auths: { one: { upload_protocols: ["tus"] } },
      listed: ["api_call", "api_upload", "search"],
      tools: "*",
      blocks: ["api_call"],
      exposed: ["search"],
      unavailable: recorded("api_call", "api_upload"),
    },
    {
      name: "the api_call the space blocks, when the server lists nothing else",
      auths: { one: {} },
      listed: ["api_call"],
      tools: "*",
      blocks: ["api_call"],
      exposed: [],
      unavailable: recorded("api_call"),
    },
    {
      name: "the api_call the space blocks, selected by name",
      auths: { one: {} },
      listed: ["api_call", "search"],
      tools: ["api_call", "search"],
      blocks: ["api_call"],
      exposed: ["search"],
      unavailable: recorded("api_call"),
    },
    {
      name: "the api_upload the space blocks beside its api_call",
      auths: { one: { upload_protocols: ["tus"] } },
      listed: ["api_upload", "search"],
      tools: "*",
      blocks: ["api_upload"],
      exposed: ["api_call", "search"],
      unavailable: recorded("api_upload"),
    },
    {
      name: "the pair of an auth the bound connection is not of",
      auths: both,
      listed: ["api_call__two", "api_upload__two", "search"],
      tools: "*",
      blocks: [],
      exposed: ["api_call__one", "search"],
      unavailable: [],
    },
  ];
  for (const { name, auths, listed, tools, blocks, exposed, unavailable } of cases) {
    it(`never exposes ${name}`, async () => {
      server.setTools(listed);
      try {
        const outcome = await launch({
          manifest: {
            ...remoteIntegrationManifest({
              name: DRIVE,
              url: server.url,
              auths: twoAuths(Object.keys(auths)),
              allowUndeclaredTools: true,
            }),
            ...apiMeta(auths),
          },
          connectedAuth: "one",
          tools,
          blocks,
        });
        expect(outcome.notStarted).toEqual([]);
        expect(outcome.tools.map((tool) => tool.split("__").slice(1).join("__")).sort()).toEqual(
          exposed,
        );
        expect(await unavailableOf(host.id)).toEqual(unavailable);
      } finally {
        server.setTools(serverOptions.tools!);
      }
    });
  }
});

describe("run integration access", () => {
  it("refuses an integration the running agent does not declare", async () => {
    await seedRunFor([]);
    const refused = await assertRunDeclaresIntegration(ID, host, host.id).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(404);
  });

  it("refuses a connection the run did not bind", async () => {
    await seedRunFor([ID]);
    let refused: unknown;
    try {
      requireRunBoundConnection(ID, host, host.id, crypto.randomUUID(), "connection");
    } catch (err) {
      refused = err;
    }
    expect((refused as ApiError).code).toBe("connection_not_in_run");
  });
});

describe("exposed tool names", () => {
  // Real `@scope/name` ids, normalised: none of them is a valid prefix as is.
  const API = "@recette-r3/api-amont";
  const NOTES = "@recette-r3/notes-mcp";
  const PLATFORM = "@appstrate/platform";
  const PLATFORM_SELECTION = ["log", "note", "pin", "recall_memory", "run_history"];
  // Two ids whose normalised forms are cut to the same 20 characters.
  const COLLIDE_ONE = "@recette-r3/collide-alpha-one";
  const COLLIDE_TWO = "@recette-r3/collide-alpha-two";
  const PROVIDER_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
  const NOTES_TOKEN = "tok-notes-SECRET";

  let notes: FakeMcpServer;
  let restoreSystem: () => void = () => {};

  beforeAll(() => {
    notes = startFakeMcpServer({ tools: ["search", "gros"], bearer: NOTES_TOKEN });
  });
  afterAll(() => notes.stop());
  afterEach(() => restoreSystem());

  const apiManifest = (name: string) =>
    apiIntegrationManifest({
      name,
      apiCall: { authKey: "api_key" },
      auths: { api_key: bearerApiKeyAuth(["https://api.example.test/**"]) },
    });

  /** Seeds the integrations and their connections; returns the run's specs from the real resolver. */
  async function resolvedSpecs(opts: {
    apis: string[];
    extraApiConnection?: boolean;
    platformTools?: string[];
  }) {
    restoreSystem = await installRuntimeBoundSystemPackages();
    const bindings: ResolvedConnectionMap = {};
    const bind = (id: string, connection: string, label: string) => {
      (bindings[id] ??= []).push({
        connectionId: connection,
        source: "member_pin",
        label,
        accountId: label,
      });
    };
    for (const id of opts.apis) {
      await seedProxyIntegration(ctx, apiManifest(id));
      bind(id, await seedProxyConnection(ctx, id, "api_key", { token: TOKEN }), "acct-1");
    }
    if (opts.extraApiConnection) {
      const id = opts.apis[0]!;
      bind(id, await seedProxyConnection(ctx, id, "api_key", { token: TOKEN }, "acct-2"), "acct-2");
    }
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: NOTES,
        url: notes.url,
        tools_policy: { search: {}, gros: {} },
        auths: { api_key: bearerApiKeyAuth([`${notes.origin}/**`]) },
      }),
    );
    bind(NOTES, await seedProxyConnection(ctx, NOTES, "api_key", { token: NOTES_TOKEN }), "acct-1");

    const declared = [...opts.apis, NOTES, PLATFORM];
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: {
        schema_version: "0.2",
        type: "agent",
        name: AGENT,
        version: "1.0.0",
        display_name: "Agent",
        dependencies: { integrations: Object.fromEntries(declared.map((id) => [id, "^1.0.0"])) },
        integrations_configuration: {
          ...Object.fromEntries(opts.apis.map((id) => [id, { tools: ["api_call"] }])),
          [NOTES]: { tools: ["search", "gros"] },
          [PLATFORM]: { tools: opts.platformTools ?? PLATFORM_SELECTION },
        },
      },
      resolvedConnections: bindings,
    });
    expect(dropped).toEqual([]);
    await seedRunFor(declared);
    host.resolvedConnections = bindings;
    await db.update(runs).set({ resolvedConnections: bindings }).where(eq(runs.id, host.id));
    return specs;
  }

  const exposed = async (specs: IntegrationSpawnSpec[]) => {
    const { sources, notStarted } = await open(specs);
    expect(notStarted).toEqual([]);
    await sources.close();
    return [...sources.toolNames].sort();
  };

  it("exposes api_call, platform and remote MCP tools under their normalised namespaces", async () => {
    const specs = await resolvedSpecs({ apis: [API] });
    // The resolver hands the raw package id as the namespace: nothing is normalised before.
    expect(specs.map((s) => s.namespace).sort()).toEqual([API, PLATFORM, NOTES].sort());
    const names = await exposed(specs);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual([
      "appstrate_platform__log",
      "appstrate_platform__note",
      "appstrate_platform__pin",
      "appstrate_platform__recall_memory",
      "appstrate_platform__run_history",
      "recette_r3_api_amont__api_call",
      "recette_r3_notes_mcp__gros",
      "recette_r3_notes_mcp__search",
    ]);
  });

  it("answers `run_context` from the run's row at each call, not from the loop's copy", async () => {
    const specs = await resolvedSpecs({ apis: [], platformTools: ["run_context"] });
    const other = await memberContext(ctx, "member");
    const { sources, tools } = await open(specs);
    const context = async () => {
      const result = (await tools.get("appstrate_platform__run_context")!.execute("c1", {})) as {
        content: { text: string }[];
      };
      return JSON.parse(result.content[0]!.text) as { person: unknown; conversation_id: string };
    };
    expect(await context()).toMatchObject({
      person: { type: "user", id: ctx.user.id, role: "owner" },
      conversation_id: host.id,
    });
    await db
      .update(runs)
      .set({ userId: other.user.id, conversationId: "run_opener" })
      .where(eq(runs.id, host.id));
    expect(await context()).toMatchObject({
      person: { type: "user", id: other.user.id, role: "member" },
      conversation_id: "run_opener",
    });
    await sources.close();
  });

  it("gives two ids that normalise alike distinct namespaces, stable across opens", async () => {
    const specs = await resolvedSpecs({ apis: [COLLIDE_ONE, COLLIDE_TWO] });
    const names = await exposed(specs);
    const apiCalls = names.filter((name) => name.endsWith("__api_call"));
    expect(new Set(apiCalls).size).toBe(2);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual([
      "appstrate_platform__log",
      "appstrate_platform__note",
      "appstrate_platform__pin",
      "appstrate_platform__recall_memory",
      "appstrate_platform__run_history",
      "recette_r3_collide_a_2__api_call",
      "recette_r3_collide_a__api_call",
      "recette_r3_notes_mcp__gros",
      "recette_r3_notes_mcp__search",
    ]);
    // The same plan gets the same names on every open.
    expect(await exposed(specs)).toEqual(names);
  });

  it("exposes one name per tool for an integration bound through several connections", async () => {
    const specs = await resolvedSpecs({ apis: [API], extraApiConnection: true });
    expect(specs.filter((s) => s.integrationId === API)).toHaveLength(2);
    const names = await exposed(specs);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual([
      "appstrate_platform__log",
      "appstrate_platform__note",
      "appstrate_platform__pin",
      "appstrate_platform__recall_memory",
      "appstrate_platform__run_history",
      "recette_r3_api_amont__api_call",
      "recette_r3_notes_mcp__gros",
      "recette_r3_notes_mcp__search",
    ]);
  });
});

describe("api_upload tool source", () => {
  const FILES = "@acme/files";
  const FILE_BYTES = new Uint8Array(300 * 1024).map((_, i) => i % 251);
  let upstream: ReturnType<typeof Bun.serve>;
  let dir: string;
  let workspace: WorkspacePort;
  const seen: { method: string; authorization: string | null; size: number }[] = [];
  let stored = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "appstrate-api-upload-"));
    workspace = localWorkspacePort(dir);
    await workspace.write("out/report.bin", FILE_BYTES);
    // A tus server: a POST opens the session, each PATCH appends its chunk.
    upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const body = new Uint8Array(await req.arrayBuffer());
        seen.push({
          method: req.method,
          authorization: req.headers.get("authorization"),
          size: body.byteLength,
        });
        if (req.method === "POST") {
          stored = 0;
          return new Response(null, { status: 201, headers: { location: "/files/1" } });
        }
        stored += body.byteLength;
        return new Response(null, { status: 204, headers: { "upload-offset": String(stored) } });
      },
    });
  });
  afterAll(() => {
    upstream.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  async function seedFiles(protocols: string[]): Promise<IntegrationSpawnSpec> {
    const origin = `http://127.0.0.1:${upstream.port}`;
    await seedProxyIntegration(
      ctx,
      apiIntegrationManifest({
        name: FILES,
        apiCall: { authKey: "api_key", uploadProtocols: protocols },
        auths: { api_key: bearerApiKeyAuth([`${origin}/**`]) },
      }),
    );
    const bound = await seedProxyConnection(ctx, FILES, "api_key", { token: TOKEN });
    await seedRunFor([FILES], "platform", { [FILES]: bound });
    seen.length = 0;
    return {
      integrationId: FILES,
      namespace: "files",
      connection: { id: bound, label: "acct-1", accountId: "acct-1" },
      sourceKind: "none",
      manifest: { name: FILES, version: "1.0.0" },
      spawnEnv: {},
      apiCalls: [
        {
          authKey: "api_key",
          toolName: "api_call",
          authorizedUris: [`${origin}/**`],
          uploadProtocols: protocols,
        },
      ],
    };
  }

  /** Opens with the workspace and the finisher a run uses: a failed result throws, as in Pi. */
  const openWithWorkspace = (spec: IntegrationSpawnSpec) =>
    open([spec], {
      workspace,
      finishResult: largeResultFinisher(
        createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 }).open({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          kind: "run",
          id: host.id,
        }),
      ),
    });

  it("serves api_upload with a workspace, beside its api_call", async () => {
    const spec = await seedFiles(["tus"]);
    const { sources } = await open([spec], { workspace });
    expect([...sources.toolNames].sort()).toEqual(["files__api_call", "files__api_upload"]);
    await sources.close();
  });

  it("serves no api_upload when the agent's methods can serve none of its protocols", async () => {
    const spec = await seedFiles(["tus"]);
    const apiCalls = spec.apiCalls!.map((cfg) => ({
      ...cfg,
      apiAccess: { methods: ["GET" as const, "POST" as const, "PUT" as const] },
    }));
    const { sources } = await open([{ ...spec, apiCalls }], { workspace });
    expect([...sources.toolNames]).toEqual(["files__api_call"]);
    await sources.close();
  });

  it("serves no api_upload without a workspace: only the inline api_call", async () => {
    const spec = await seedFiles(["tus"]);
    const { sources } = await open([spec]);
    expect([...sources.toolNames]).toEqual(["files__api_call"]);
    await sources.close();
  });

  // The integration's own server lists tools named like the platform's: they never take the
  // platform's names, with a workspace (`api_upload` served) or without one (it is not).
  describe("a local server listing tools named api_call and api_upload", () => {
    async function openLocal(
      toolAllowlist: string[] | undefined,
      withWorkspace: boolean,
    ): Promise<{
      names: string[];
      tools: Map<string, Registered>;
      started: IntegrationSpawnSpec[];
      nativeCalls: string[];
      notStarted: Array<{ integrationId: string; error: string }>;
      close: () => Promise<void>;
    }> {
      const { toolAllowlist: _selection, ...spec } = await seedFiles(["tus"]);
      const fake = startFakeSandbox({
        tools: { [FILES]: [{ name: "api_call" }, { name: "api_upload" }, { name: "exec" }] },
      });
      const started: IntegrationSpawnSpec[] = [];
      let session: SandboxSession | undefined;
      const { sources, tools, notStarted } = await open(
        [
          {
            ...spec,
            sourceKind: "local",
            // As the launch reserves them.
            hiddenTools: ["api_call", "api_upload"],
            ...(toolAllowlist ? { toolAllowlist } : {}),
          },
        ],
        {
          ...(withWorkspace ? { workspace } : {}),
          startSandbox: async (specs) => {
            started.push(...specs);
            session = await openSandboxSession({
              runId: host.id,
              plan: {
                runToken: "run-token",
                timeout: 60,
                resources: defaultTestAgentResources(),
              },
              workspace: false,
              specs,
              signal: new AbortController().signal,
              backend: fake.backend,
              connectDeadlineMs: 2_000,
              bootGraceMs: 0,
              health: { intervalMs: 60_000 },
            });
            return session;
          },
        },
      );
      return {
        names: [...sources.toolNames].sort(),
        tools,
        started,
        notStarted,
        nativeCalls: fake.calls.map((call) => call.name),
        close: async () => {
          await sources.close();
          await session?.stop();
          fake.close();
        },
      };
    }

    it("starts on its api_call alone, none of the server's tools selected", async () => {
      const local = await openLocal(["api_call"], false);
      try {
        expect(local.names).toEqual(["files__api_call"]);
        expect(local.notStarted).toEqual([]);
      } finally {
        await local.close();
      }
    });

    for (const selection of [["api_call", "api_upload", "exec"], undefined]) {
      const form = selection ? "a selection naming them" : "every tool selected";
      it(`serves its api_call and api_upload, never the server's, under ${form}`, async () => {
        const local = await openLocal(selection, true);
        try {
          expect(local.names).toEqual(["files__api_call", "files__api_upload", "files__exec"]);
          // The server is asked for none of them.
          expect(local.started[0]!.toolAllowlist).toEqual(selection ? ["exec"] : undefined);
          await local.tools
            .get("files__api_call")!
            .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/files` });
          expect(seen.map((r) => r.authorization)).toEqual([`Bearer ${TOKEN}`]);
          expect(local.nativeCalls).toEqual([]);
        } finally {
          await local.close();
        }
      });

      it(`leaves api_upload unserved without a workspace, the server's included, under ${form}`, async () => {
        const local = await openLocal(selection, false);
        try {
          expect(local.names).toEqual(["files__api_call", "files__exec"]);
        } finally {
          await local.close();
        }
      });
    }
  });

  it("uploads a workspace file in chunks with the bound credential, its bytes never in the result", async () => {
    const spec = await seedFiles(["tus"]);
    const { sources, tools } = await openWithWorkspace(spec);
    const result = await tools.get("files__api_upload")!.execute("u1", {
      target: `http://127.0.0.1:${upstream.port}/files`,
      fromFile: "out/report.bin",
      uploadProtocol: "tus",
      partSizeBytes: 128 * 1024,
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(TOKEN);
    expect(JSON.parse((result as { content: { text: string }[] }).content[0]!.text)).toMatchObject({
      ok: true,
    });
    expect(seen.map((r) => r.method)).toEqual(["POST", "PATCH", "PATCH", "PATCH"]);
    expect(seen.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(seen.reduce((n, r) => n + r.size, 0)).toBe(FILE_BYTES.byteLength);
    // Each chunk is one journaled call of the run's connection, for the one action.
    await drainAudits(5_000);
    const journaled = await db
      .select({ toolCallId: connectionCalls.toolCallId })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, spec.connection!.id));
    expect(journaled).toEqual(Array(4).fill({ toolCallId: "u1" }));
    await sources.close();
  });

  it("refuses a protocol the integration does not declare, sending nothing", async () => {
    const spec = await seedFiles(["tus"]);
    const { sources, tools } = await openWithWorkspace(spec);
    await expect(
      tools.get("files__api_upload")!.execute("u1", {
        target: `http://127.0.0.1:${upstream.port}/files`,
        fromFile: "out/report.bin",
        uploadProtocol: "s3-multipart",
      }),
    ).rejects.toThrow("not declared by this integration");
    expect(seen).toEqual([]);
    await sources.close();
  });
});

describe("a local source announced from its manifest", () => {
  const SEARCH_SCHEMA = {
    type: "object" as const,
    properties: { query: { type: "string" } },
    required: ["query"],
  };
  const CREATE_SCHEMA = { type: "object" as const, properties: { title: { type: "string" } } };
  const declared = [
    { name: "search", description: "Search the docs", inputSchema: SEARCH_SCHEMA },
    { name: "create", description: "Create a doc", inputSchema: CREATE_SCHEMA },
  ];
  const definitions = {
    [ID]: {
      search: { description: "Search the docs", inputSchema: SEARCH_SCHEMA },
      create: { description: "Create a doc", inputSchema: CREATE_SCHEMA },
    },
  };

  async function openDeclared(options: {
    declaredTools?: IntegrationSpawnSpec["declaredTools"];
    toolAllowlist?: string[];
    listed?: NonNullable<Parameters<typeof startFakeSandbox>[0]>["definitions"];
    isReady: () => boolean;
    overrides?: Partial<OpenRunToolSourcesInput>;
  }) {
    await seedRunFor([ID]);
    const fake = startFakeSandbox({
      tools: { [ID]: [{ name: "search" }, { name: "create" }] },
      definitions: options.listed ?? definitions,
      state: () => (options.isReady() ? { state: "ready" } : { state: "starting" }),
    });
    let session: SandboxSession | undefined;
    const opened = await open(
      [
        {
          ...remoteSpec({
            toolAllowlist: options.toolAllowlist ?? ["search", "create"],
            blockedTools: [],
            hiddenTools: [],
          }),
          sourceKind: "local",
          manifest: { name: ID, version: "1.0.0", server: { type: "node", entry_point: "x.ts" } },
          ...(options.declaredTools ? { declaredTools: options.declaredTools } : {}),
        },
      ],
      {
        ...options.overrides,
        startSandbox: async (specs) => {
          session = await openSandboxSession({
            runId: host.id,
            plan: {
              runToken: "run-token",
              timeout: 60,
              resources: defaultTestAgentResources(),
            },
            workspace: false,
            specs,
            signal: new AbortController().signal,
            backend: fake.backend,
            connectDeadlineMs: 2_000,
            bootGraceMs: 0,
            health: { intervalMs: 60_000 },
          });
          return session;
        },
      },
    );
    return {
      ...opened,
      fake,
      close: async () => {
        await opened.sources.close();
        await session?.stop();
        fake.close();
      },
    };
  }

  it("returns before the sandbox is ready, exposes the declared definitions, and a call waits", async () => {
    let ready = false;
    const local = await openDeclared({ declaredTools: declared, isReady: () => ready });
    try {
      expect([...local.sources.toolNames].sort()).toEqual(["docs__create", "docs__search"]);
      const search = local.sources.announced.find(
        (a) => a.definition.descriptor.name === "docs__search",
      )!;
      expect(search.definition.descriptor.description).toBe("Search the docs");
      expect(search.definition.descriptor.inputSchema).toMatchObject(SEARCH_SCHEMA);
      expect(local.fake.calls).toEqual([]);
      const call = local.tools.get("docs__search")!.execute("c1", { query: "x" });
      await Bun.sleep(50);
      expect(local.fake.calls).toEqual([]);
      ready = true;
      await call;
      expect(local.fake.calls.map((c) => c.name)).toEqual(["docs__search"]);
      expect(local.notStarted).toEqual([]);
    } finally {
      await local.close();
    }
  });

  it("reports no drift when the real listing matches the declared definitions", async () => {
    const local = await openDeclared({ declaredTools: declared, isReady: () => true });
    try {
      const result = (await local.tools.get("docs__search")!.execute("c1", { query: "x" })) as {
        content: { text: string }[];
      };
      expect(JSON.parse(result.content[0]!.text)).toEqual({ query: "x" });
    } finally {
      await local.close();
    }
  });

  it("refuses the first call of a tool whose real definition differs, with the current one", async () => {
    await db
      .insert(orgPackageSettings)
      .values({ orgId: ctx.orgId, packageId: ID, toolAdmission: "auto" });
    const local = await openDeclared({
      declaredTools: declared,
      isReady: () => true,
      listed: {
        [ID]: {
          ...definitions[ID],
          search: { description: "Search v2", inputSchema: SEARCH_SCHEMA },
        },
      },
    });
    try {
      const search = local.tools.get("docs__search")!;
      await expect(search.execute("c1", { query: "x" })).rejects.toThrow(
        "changed since it was announced",
      );
      await expect(search.execute("c2", { query: "x" })).resolves.toBeDefined();
      // The unchanged tool goes through at once.
      await expect(local.tools.get("docs__create")!.execute("c3", {})).resolves.toBeDefined();
    } finally {
      await local.close();
    }
  });

  it("settles a required source that becomes ready after the connect deadline, within its own", async () => {
    const since = Date.now();
    const local = await openDeclared({
      declaredTools: declared,
      isReady: () => Date.now() - since > 500,
      overrides: {
        requiredIntegrationIds: new Set([ID]),
        connectDeadlineMs: 200,
        sandboxReadinessMs: 3_000,
      },
    });
    try {
      expect(await local.sources.required).toBeNull();
      expect(local.requiredFailures).toEqual([]);
    } finally {
      await local.close();
    }
  });

  it("makes a call wait for the sandbox as long as it may take to start, past the connect deadline", async () => {
    const since = Date.now();
    const local = await openDeclared({
      declaredTools: declared,
      isReady: () => Date.now() - since > 500,
      overrides: { connectDeadlineMs: 150, sandboxReadinessMs: 5_000 },
    });
    try {
      await local.tools.get("docs__search")!.execute("c1", { query: "x" });
      expect(local.fake.calls.map((c) => c.name)).toEqual(["docs__search"]);
    } finally {
      await local.close();
    }
  });

  it("reports the first required source that fails, with its own error", async () => {
    const local = await openDeclared({
      declaredTools: declared,
      isReady: () => false,
      overrides: {
        requiredIntegrationIds: new Set([ID]),
        connectDeadlineMs: 5_000,
        sandboxReadinessMs: 300,
      },
    });
    try {
      const failure = await local.sources.required;
      expect(failure?.integrationId).toBe(ID);
      expect(String(failure?.error)).toContain("was not ready within 300 ms");
    } finally {
      await local.close();
    }
  });

  it("fails a required source whose selection is empty", async () => {
    const local = await openDeclared({
      declaredTools: declared,
      toolAllowlist: [],
      isReady: () => true,
      overrides: { requiredIntegrationIds: new Set([ID]) },
    });
    try {
      expect(String((await local.sources.required)?.error)).toContain("0 tools registered");
    } finally {
      await local.close();
    }
  });

  it("waits for the sandbox when the spec carries no declared definitions", async () => {
    let ready = false;
    const opening = openDeclared({ isReady: () => ready });
    // The resolver leaves `declaredTools` off a catalog with an entry lacking a schema: the open
    // does not return until the sandbox reports.
    const state = await Promise.race([
      opening.then(() => "opened"),
      Bun.sleep(300).then(() => "waiting"),
    ]);
    expect(state).toBe("waiting");
    ready = true;
    const local = await opening;
    expect([...local.sources.toolNames].sort()).toEqual(["docs__create", "docs__search"]);
    await local.close();
  });
});
