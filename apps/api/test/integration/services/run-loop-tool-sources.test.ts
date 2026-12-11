// SPDX-License-Identifier: Apache-2.0

/**
 * The tool sources of a run the platform executes in-process: a remote integration's MCP server
 * on loopback reached through the credential proxy's core with the run's bound connection, the
 * platform's own run tools, and the run's access rule.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { connectionCalls, integrationToolSnapshots, runs } from "@appstrate/db/schema";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import {
  API_CALLS_IN_FLIGHT_PER_RUN,
  createLargeResultStore,
  largeBodyStats,
} from "@appstrate/runner-pi/large-result";
import { largeResultFinisher } from "@appstrate/runner-pi/read-resource-tool";
import { actorFromIds } from "../../../src/lib/actor.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import { logger } from "../../../src/lib/logger.ts";
import { drainAudits } from "../../../src/services/audit.ts";
import { recordToolSnapshot } from "../../../src/services/integration-tool-snapshots.ts";
import {
  openRunToolSources,
  type OpenRunToolSourcesInput,
  type RunToolHost,
} from "../../../src/services/run-loop/tool-sources/index.ts";
import {
  assertRunDeclaresIntegration,
  requireRunBoundConnection,
} from "../../../src/services/run-integration-access.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { sidecarToolNames } from "../../helpers/sidecar-tool-names.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import {
  startFakeMcpServer,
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
    runOrigin: origin,
    actor: withActor ? actorFromIds(ctx.user.id, null) : null,
    apiKeyId: null,
    resolvedConnections,
    resolvedIntegrationVersions: null,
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
  const sources = await openRunToolSources({
    host,
    specs,
    requiredIntegrationIds: new Set(),
    signal: new AbortController().signal,
    emit: () => {},
    connectDeadlineMs: 5_000,
    finishResult: async (result) => ({
      content: result.content.map((c) => ({
        type: "text" as const,
        text: (c as { text?: string }).text ?? "",
      })),
      details: undefined,
    }),
    onRequiredFailure: (integrationId, error) => requiredFailures.push({ integrationId, error }),
    ...overrides,
  });
  const tools = new Map<string, Registered>();
  for (const factory of sources.factories) {
    void factory({ registerTool: (tool: Registered) => tools.set(tool.name, tool) } as never);
  }
  return { sources, tools, requiredFailures };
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
    expect(sources.bootReport.spawned[0]!.unavailableTools).toEqual([
      { name: "create", reason: "blocked_in_space" },
      { name: "delete", reason: "hidden_tools" },
      { name: "missing", reason: "not_listed" },
    ]);
    const search = tools.get("docs__search")!;
    await search.execute("c1", { q: "a" });
    await search.execute("c2", { q: "b" });
    expect(rpc().filter((m) => m === "initialize")).toHaveLength(1);
    expect(rpc().filter((m) => m === "tools/call")).toHaveLength(2);

    await drainAudits(5_000);
    const journaled = await db
      .select({ outcome: connectionCalls.outcome, runId: connectionCalls.runId })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, connectionId));
    // The listing page and the two calls, each the run's.
    expect(journaled).toHaveLength(3);
    expect(journaled.every((row) => row.runId === host.id && row.outcome === "200")).toBe(true);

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

  it("writes no snapshot for a remote-origin run", async () => {
    await seedRunFor([ID], "remote");
    const { sources } = await open([remoteSpec()]);
    expect([...sources.toolNames]).toEqual(["docs__search"]);
    expect(await db.select().from(integrationToolSnapshots)).toEqual([]);
    await sources.close();
  });

  it("announces the stored snapshot, then returns an approved changed definition once", async () => {
    await seedRunFor([ID]);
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
    await expect(search.execute("c1", {})).rejects.toThrow("changed since the run started");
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
    expect(sources.bootReport.ok).toBe(false);
    expect(requiredFailures.map((f) => f.integrationId)).toEqual([ID]);
    const error = sources.bootReport.failed[0]!.error;
    expect(error).not.toContain("tok-WRONG-SECRET");
    expect(error).not.toContain(TOKEN);
    await sources.close();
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
    const { sources } = await open([remoteSpec()]);
    expect(sources.bootReport.failed.map((f) => f.integrationId)).toEqual([ID]);
    expect(await journalOf(connectionId)).toEqual([{ outcome: "401" }]);
    await sources.close();
  });

  it("stops a handshake past the connect deadline: nothing more goes out with the credential", async () => {
    await seedRunFor([ID]);
    const held = holdAnswers("initialize");
    const { sources } = await open([remoteSpec()], { connectDeadlineMs: 2_000 });
    expect(sources.bootReport.failed.map((f) => f.integrationId)).toEqual([ID]);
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
    const { sources } = await open(
      [
        remoteSpec(),
        remoteSpec({ connection: { id: second, label: "acct-2", accountId: "acct-2" } }),
      ],
      { connectDeadlineMs: 3_000 },
    );
    expect(sources.bootReport.failed).toEqual([]);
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
    const { sources, requiredFailures } = await open([remoteSpec()], {
      requiredIntegrationIds: new Set([ID]),
    });
    expect(sources.bootReport.failed.map((f) => [f.integrationId, f.error])).toEqual([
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
      const { sources, tools } = await open([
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
      expect(sources.bootReport.failed).toEqual([]);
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

describe("api_call tool source", () => {
  const REST = "@acme/rest";
  let upstream: ReturnType<typeof Bun.serve>;
  const received: { authorization: string | null; body: string }[] = [];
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
        received.push({ authorization: req.headers.get("authorization"), body: await req.text() });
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
        return Response.json({ echoed: true });
      },
    });
  });
  afterAll(() => upstream.stop(true));

  async function seedRest(): Promise<{ spec: IntegrationSpawnSpec }> {
    const origin = `http://127.0.0.1:${upstream.port}`;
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
    expect(received).toEqual([{ authorization: `Bearer ${TOKEN}`, body: '{"a":1}' }]);
    await drainAudits(5_000);
    const journaled = await db
      .select({ runId: connectionCalls.runId, outcome: connectionCalls.outcome })
      .from(connectionCalls)
      .where(eq(connectionCalls.connectionId, spec.connection!.id));
    expect(journaled).toEqual([{ runId: host.id, outcome: "200" }]);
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

  it("refuses a body the schema does not admit, non-canonical base64, or one over the cap", async () => {
    const { spec } = await seedRest();
    await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
    const { tools } = await open([spec]);
    const call = tools.get("rest__api_call")!;
    const target = `http://127.0.0.1:${upstream.port}/x`;
    await expect(call.execute("c1", { target, method: "POST", body: { a: 1 } })).rejects.toThrow(
      "Invalid api_call arguments",
    );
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
      {
        type: "text",
        text:
          "[Binary content (application/octet-stream, 2097152 bytes) not shown: this run has " +
          "no workspace to keep it.]",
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

  describe("through the run's outbound proxy", () => {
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

    const proxyUrl = () => `http://user:${PROXY_SECRET}@127.0.0.1:${proxy.port}`;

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
      const { sources, tools } = await open([spec], { proxyUrl: proxyUrl() });
      const target = `http://127.0.0.1:${upstream.port}/items`;
      let result: unknown;
      const logs = await logsDuring(async () => {
        result = await tools.get("rest__api_call")!.execute("c1", { method: "GET", target });
      });
      expect(proxied).toEqual([
        { url: target, proxyAuthorization: `Basic ${btoa(`user:${PROXY_SECRET}`)}` },
      ]);
      // The upstream got the call from the proxy, with the connection's credential.
      expect(received).toEqual([{ authorization: `Bearer ${TOKEN}`, body: "" }]);
      expect(JSON.stringify(result)).toContain("echoed");
      expect(JSON.stringify(result)).not.toContain(PROXY_SECRET);
      expect(logs).not.toContain(PROXY_SECRET);
      await sources.close();
    });

    it("names the proxy nowhere when it cannot be reached", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const dead = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
      const deadPort = dead.port;
      dead.stop(true);
      const { tools } = await open([spec], {
        proxyUrl: `http://user:${PROXY_SECRET}@127.0.0.1:${deadPort}`,
      });
      let failed: unknown;
      const logs = await logsDuring(async () => {
        failed = await tools
          .get("rest__api_call")!
          .execute("c1", { method: "GET", target: `http://127.0.0.1:${upstream.port}/x` })
          .catch((e: unknown) => e);
      });
      expect(failed).toBeInstanceOf(Error);
      expect(
        JSON.stringify({ message: (failed as Error).message, stack: (failed as Error).stack }),
      ).not.toContain(PROXY_SECRET);
      expect(logs).not.toContain(PROXY_SECRET);
      expect(received).toEqual([]);
      await drainAudits(5_000);
      expect(JSON.stringify(await db.select().from(connectionCalls))).not.toContain(PROXY_SECRET);
    });

    it("reaches a remote MCP server directly, as the sidecar does", async () => {
      await seedRunFor([ID]);
      const { sources, tools } = await open([remoteSpec()], { proxyUrl: proxyUrl() });
      await tools.get("docs__search")!.execute("c1", { q: "a" });
      expect(rpc()).toContain("tools/call");
      expect(proxied).toEqual([]);
      await sources.close();
    });

    it("leaves every call direct without a proxy", async () => {
      const { spec } = await seedRest();
      await seedRunFor([REST], "platform", { [REST]: spec.connection!.id });
      const { tools } = await open([spec], { proxyUrl: null });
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

describe("exposed tool names, as the sidecar's host names them", () => {
  // Real `@scope/name` ids, normalised as the sidecar does: none of them is a valid prefix as is.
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
  // The platform's own listing is the helper's, from its source.
  const listed = { [NOTES]: ["search", "gros"] };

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
  async function resolvedSpecs(opts: { apis: string[]; extraApiConnection?: boolean }) {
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
          [PLATFORM]: { tools: PLATFORM_SELECTION },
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
    const { sources } = await open(specs);
    expect(sources.bootReport.failed).toEqual([]);
    await sources.close();
    return [...sources.toolNames].sort();
  };

  it("exposes api_call, platform and remote MCP tools under the sidecar's names", async () => {
    const specs = await resolvedSpecs({ apis: [API] });
    // The resolver hands the raw package id as the namespace: nothing is normalised before.
    expect(specs.map((s) => s.namespace).sort()).toEqual([API, PLATFORM, NOTES].sort());
    const names = await exposed(specs);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual(await sidecarToolNames(specs, listed));
  });

  it("gives two ids that normalise alike distinct namespaces, stable and the sidecar's", async () => {
    const specs = await resolvedSpecs({ apis: [COLLIDE_ONE, COLLIDE_TWO] });
    const names = await exposed(specs);
    const apiCalls = names.filter((name) => name.endsWith("__api_call"));
    expect(new Set(apiCalls).size).toBe(2);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual(await sidecarToolNames(specs, listed));
    // The same plan gets the same names on every open.
    expect(await exposed(specs)).toEqual(names);
  });

  it("exposes one name per tool for an integration bound through several connections", async () => {
    const specs = await resolvedSpecs({ apis: [API], extraApiConnection: true });
    expect(specs.filter((s) => s.integrationId === API)).toHaveLength(2);
    const names = await exposed(specs);
    expect(names.every((name) => PROVIDER_NAME.test(name))).toBe(true);
    expect(names).toEqual(await sidecarToolNames(specs, listed));
  });
});
