// SPDX-License-Identifier: Apache-2.0
/**
 * The typed tools of an unauthenticated remote integration (AFPS §7.2) through
 * `GET /api/credential-proxy/tools` and `POST /api/credential-proxy/tools/call`: listed and called
 * outside a run with no connection, its server (a fake one on loopback, reached through the
 * operator's `EGRESS_ALLOW_INTERNAL_HOSTS` opt-in) reached directly with nothing injected, each
 * operation journaled without a connection, and every refusal answered before any exchange.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { count, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationConnections, runs, spacePackages, spaces } from "@appstrate/db/schema";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { initProxyLimits } from "../../../src/services/proxy-limits.ts";
import { _setRemoteToolTimeoutsForTesting } from "../../../src/services/credential-proxy/remote-tools.ts";
import { withEnv as withTestEnv } from "../../helpers/env.ts";
import { drainJournal, journaledCalls } from "../../helpers/connection-calls.ts";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedApiKey, seedPackage } from "../../helpers/seed.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { holdDeadline } from "../../helpers/held-deadline.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import { bearerApiKeyAuth, seedProxyIntegration } from "../../helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../helpers/integration-manifests.ts";
import {
  PNG_IMAGE_CONTENT,
  startBreakingEventStreamRelay,
  UNREADABLE_TOOL_ANSWERS,
  startFakeMcpServer,
  type FakeMcpServer,
} from "../../helpers/fake-mcp-server.ts";

const ID = "@acme/files";
const TOOL = "acme_files__read_media_file";

let server: FakeMcpServer;
let restoreEgress: () => void;

beforeAll(() => {
  restoreEgress = allowLoopbackOAuthEgress();
  server = startFakeMcpServer({
    tools: [
      {
        name: "read_media_file",
        description: "Reads an image.",
        result: { content: [PNG_IMAGE_CONTENT] },
      },
      "write_file",
    ],
  });
});

afterAll(() => {
  server.stop();
  restoreEgress();
});

/** No `auths`: the integration binds no connection. `write_file` is outside its policy. */
const unauthenticated = (url = server.url): IntegrationManifest =>
  remoteIntegrationManifest({
    name: ID,
    displayName: "Files",
    url,
    tools_policy: { read_media_file: {} },
  });

/** A loopback server answering every request with `respond`, counting what it received. */
function startServer(respond: (req: Request) => Response | Promise<Response>) {
  const received: string[] = [];
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      received.push(req.url);
      return respond(req);
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    port: http.port,
    received,
    stop: () => http.stop(true),
  };
}

/** Runs `use` under `env`, the proxy limits read again from it. */
const withEnv = (env: Record<string, string>, use: () => Promise<void>) =>
  withTestEnv(env, use, initProxyLimits);

/** Runs `use` under shortened remote-tool deadlines, restored afterwards. */
async function withTimeouts(next: { callMs?: number; listMs?: number }, use: () => Promise<void>) {
  _setRemoteToolTimeoutsForTesting(next);
  try {
    await use();
  } finally {
    _setRemoteToolTimeoutsForTesting();
  }
}

/** What a call gets once its body was dropped on a cross-host redirect. */
const CROSS_HOST_OUTCOME = [502, "bad_gateway"];

interface Tool {
  catalog_unreadable?: boolean;
  name: string;
  kind: string;
  remote_name?: string;
  description: string;
  input_schema?: unknown;
  connection_ids: string[];
}
interface Listing {
  tools: Tool[];
  connections: unknown[];
  not_ready: { integration_package_id: string; proxy_connection: { status: string } }[];
  unlisted: { integration_package_id: string; refusal: { code: string; detail: string } }[];
  unreachable: { integration_package_id: string; listing_failure?: string }[];
  pending_approval: { integration_package_id: string; tools: number }[];
  unpublished: string[];
  code?: string;
}

describe("the typed tools of an unauthenticated remote integration", () => {
  let ctx: TestContext;
  let apiKey: string;
  let apiKeyId: string;

  const seedKey = (holder: TestContext, scopes = ["credential-proxy:call-own"]) =>
    seedApiKey({
      orgId: holder.orgId,
      spaceId: holder.defaultSpaceId,
      createdBy: holder.user.id,
      scopes,
    });
  const keyOf = async (holder: TestContext) => (await seedKey(holder)).rawKey;

  const headers = (key: string) => ({
    Authorization: `Bearer ${key}`,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": ctx.defaultSpaceId,
  });

  const list = async (query: Record<string, string> = {}, key = apiKey) => {
    const res = await getTestApp().request(
      `/api/credential-proxy/tools?${new URLSearchParams(query).toString()}`,
      { headers: headers(key) },
    );
    return { status: res.status, body: (await res.json()) as Listing };
  };

  const call = async (body: Record<string, unknown>, key = apiKey) => {
    const res = await getTestApp().request("/api/credential-proxy/tools/call", {
      method: "POST",
      headers: { ...headers(key), "Content-Type": "application/json" },
      body: JSON.stringify({ integration_package_id: ID, ...body }),
    });
    return {
      status: res.status,
      proxyStatus: res.headers.get("proxy-status"),
      body: (await res.json()) as {
        result?: { content: unknown[] };
        code?: string;
        detail?: string;
        param?: string;
        upstream_status?: number;
      },
    };
  };

  /** The proxy's own refusal of a target, as the proxied path answers it. */
  const expectEgressRefusal = (called: Awaited<ReturnType<typeof call>>, origin: string) => {
    expect(called.status).toBe(403);
    expect(called.body.code).toBe("blocked_target");
    expect(called.body.detail).toBe(`The MCP server at ${origin} is refused by the egress guard.`);
    expect(called.proxyStatus).toContain("error=destination_ip_prohibited");
  };

  const journal = () => journaledCalls(ctx, ID);

  // A row written after the test would land in the next test's database.
  afterEach(drainJournal);

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    clearAllCachesLocally();
    forgetProtocolEras();
    ctx = await createTestContext({ orgSlug: "acme" });
    ({ rawKey: apiKey, id: apiKeyId } = await seedKey(ctx));
    server.requests.length = 0;
  });

  it("is found by a targeted search, by name and by the general one, never as not ready", async () => {
    await seedProxyIntegration(ctx, unauthenticated());

    const targeted = await list({ integration_package_id: ID });
    expect(targeted.status).toBe(200);
    expect(targeted.body.tools).toEqual([
      expect.objectContaining({
        kind: "remote",
        name: TOOL,
        remote_name: "read_media_file",
        description: "Files. Reads an image.",
        input_schema: { type: "object", properties: {} },
        connection_ids: [],
      }),
    ]);
    expect(targeted.body.connections).toEqual([]);
    expect(targeted.body.not_ready).toEqual([]);
    expect(targeted.body.unlisted).toEqual([]);

    const general = await list();
    expect(general.body.tools.map((tool) => tool.name)).toEqual([TOOL]);
    expect(general.body.not_ready).toEqual([]);

    const named = await list({ name: TOOL });
    expect(named.body.tools.map((tool) => tool.name)).toEqual([TOOL]);
    // No request carried a credential.
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);
  });

  it("is called by the listed name with no connection, nothing injected, the image relayed", async () => {
    await seedProxyIntegration(ctx, unauthenticated());
    const { body: listed } = await list({ integration_package_id: ID });
    server.requests.length = 0;

    const { status, body } = await call({ name: listed.tools[0]!.remote_name, arguments: {} });
    expect(status).toBe(200);
    expect(body.result!.content).toEqual([PNG_IMAGE_CONTENT]);
    expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
    expect(server.requests.every((r) => r.headers.get("authorization") === null)).toBe(true);

    // No connection and no run was made for it.
    const [connections] = await db.select({ n: count() }).from(integrationConnections);
    const [runRows] = await db.select({ n: count() }).from(runs);
    expect(connections!.n).toBe(0);
    expect(runRows!.n).toBe(0);
  });

  it("journals each operation that reached the server, with no connection and no owner", async () => {
    await seedProxyIntegration(ctx, unauthenticated());
    await list({ integration_package_id: ID });
    // Served from the shared catalog: no exchange, no row.
    await list({ integration_package_id: ID });
    await call({ name: "read_media_file" });

    const rows = await journal();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        connectionId: null,
        ownerType: null,
        ownerId: null,
        actorType: "user",
        actorId: ctx.user.id,
        spaceId: ctx.defaultSpaceId,
        runId: null,
        apiKeyId,
        authMethod: "api_key",
        method: "POST",
        outcome: "200",
        host: "127.0.0.1",
      });
    }

    // The space's governor reads them at its door, without a connection.
    const res = await getTestApp().request("/api/integrations/calls", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { connection_id: string | null; integration_package_id?: string; outcome: string }[];
    };
    expect(data).toHaveLength(2);
    expect(data.every((row) => row.connection_id === null && row.outcome === "200")).toBe(true);
  });

  it("shares the catalog across the organization's callers", async () => {
    await seedProxyIntegration(ctx, unauthenticated());
    await list({ integration_package_id: ID });
    const exchanges = server.requests.length;
    const operator = await memberContext(ctx, "member", "operator");
    const { body } = await list({ integration_package_id: ID }, await keyOf(operator));
    expect(body.tools.map((tool) => tool.name)).toEqual([TOOL]);
    expect(server.requests.length).toBe(exchanges);
  });

  it("lets an operator (`credential-proxy:call-own`) list and call", async () => {
    await seedProxyIntegration(ctx, unauthenticated());
    const operator = await keyOf(await memberContext(ctx, "member", "operator"));
    expect((await list({ integration_package_id: ID }, operator)).body.tools).toHaveLength(1);
    const { status, body } = await call({ name: "read_media_file" }, operator);
    expect(status).toBe(200);
    expect(body.result!.content).toEqual([PNG_IMAGE_CONTENT]);
  });

  describe("refusals before any exchange", () => {
    it("in a space that closes the credential proxy", async () => {
      await seedProxyIntegration(ctx, unauthenticated());
      await db
        .update(spaces)
        .set({ credentialProxyOpen: false })
        .where(eq(spaces.id, ctx.defaultSpaceId));

      const listed = await list({ integration_package_id: ID });
      expect([listed.status, listed.body.code]).toEqual([403, "credential_proxy_closed"]);
      const called = await call({ name: "read_media_file" });
      expect([called.status, called.body.code]).toEqual([403, "credential_proxy_closed"]);
      expect(server.requests).toEqual([]);
    });

    it("to a member holding no credential-proxy permission (a runner)", async () => {
      await seedProxyIntegration(ctx, unauthenticated());
      const runner = await keyOf(await memberContext(ctx, "member", "runner"));

      const listed = await list({ integration_package_id: ID }, runner);
      expect([listed.status, listed.body.code]).toEqual([403, "forbidden"]);
      const called = await call({ name: "read_media_file" }, runner);
      expect([called.status, called.body.code]).toEqual([403, "forbidden"]);
      expect(server.requests).toEqual([]);
    });

    it("for an integration switched off in the space", async () => {
      await seedProxyIntegration(ctx, unauthenticated());
      await db.update(spacePackages).set({ enabled: false }).where(eq(spacePackages.packageId, ID));

      expect((await list({ integration_package_id: ID })).status).toBe(404);
      expect((await list()).body.tools).toEqual([]);
      const called = await call({ name: "read_media_file" });
      expect(called.status).toBe(404);
      expect(called.body.detail).toContain("not active in this space");
      expect(server.requests).toEqual([]);
    });

    it("for a tool outside the manifest's policy", async () => {
      await seedProxyIntegration(ctx, unauthenticated());
      const called = await call({ name: "write_file" });
      expect(called.status).toBe(404);
      expect(called.body.detail).toContain("offers no tool named 'write_file'");
      expect(server.requests).toEqual([]);
      // Listed, the server's tool outside the policy is not offered either.
      expect((await list({ integration_package_id: ID })).body.tools.map((t) => t.name)).toEqual([
        TOOL,
      ]);
    });

    it("for a call naming a connection, which the integration binds none of", async () => {
      await seedProxyIntegration(ctx, unauthenticated());
      const called = await call({
        name: "read_media_file",
        connection_id: crypto.randomUUID(),
      });
      expect(called.status).toBe(404);
      expect(called.body.code).toBe("credential_not_found");
      expect(called.body.detail).toBe(
        `Integration '${ID}' declares no authentication and binds no connection: call it without \`connection_id\`.`,
      );
      expect(called.body.param).toBe("connection_id");
      expect(server.requests).toEqual([]);
      expect(await journal()).toEqual([]);
    });

    it("for a server the egress guard refuses (plain http to a host the operator does not trust)", async () => {
      await seedProxyIntegration(ctx, unauthenticated("http://mcp.untrusted.test/mcp"));
      const called = await call({ name: "read_media_file" });
      expectEgressRefusal(called, "http://mcp.untrusted.test");
      const listed = await list({ integration_package_id: ID });
      expect(listed.body.tools).toEqual([]);
      expect(listed.body.unlisted.map((entry) => entry.refusal.code)).toEqual(["blocked_target"]);
      expect(await journal()).toEqual([]);
    });
  });

  // The https floor on a redirect hop is proven in `unit/services/credential-proxy-direct-egress`.
  it("refuses a redirect to a loopback address the operator does not trust, its target receiving nothing", async () => {
    const redirectTarget = startServer(() => new Response("reached"));
    const redirecting = startServer(
      () =>
        new Response(null, {
          status: 307,
          headers: { Location: `https://localhost:${redirectTarget.port}/mcp` },
        }),
    );
    try {
      // `localhost` out of the allowlist: untrusted, and resolving to loopback.
      await withEnv({ EGRESS_ALLOW_INTERNAL_HOSTS: "127.0.0.1" }, async () => {
        await seedProxyIntegration(ctx, unauthenticated(redirecting.url));
        const called = await call({ name: "read_media_file" });
        expect([called.status, called.body.code]).toEqual([403, "blocked_target"]);
        expect(called.body.detail).toBe(
          `The MCP server at ${new URL(redirecting.url).origin} redirected to localhost, which the egress guard refuses.`,
        );
        expect(called.proxyStatus).toContain("error=destination_ip_prohibited");
        const listed = await list({ integration_package_id: ID });
        expect(listed.body.unlisted.map((entry) => entry.refusal.code)).toEqual(["blocked_target"]);
      });
      expect(redirecting.received.length).toBeGreaterThan(0);
      expect(redirectTarget.received).toEqual([]);
      // The first hop was sent: journaled as the refusal of its redirect.
      expect((await journal()).map((row) => row.outcome)).toEqual([
        "blocked_target",
        "blocked_target",
      ]);
    } finally {
      redirecting.stop();
      redirectTarget.stop();
    }
  });

  for (const sse of [false, true]) {
    it(`refuses an answer past the proxy's \`max_response_bytes\`${sse ? ", in an event stream" : ""}`, async () => {
      const big = startFakeMcpServer({
        tools: [
          {
            name: "read_media_file",
            result: { content: [{ type: "text", text: "x".repeat(8192) }] },
          },
        ],
        sse,
      });
      try {
        // Under a deadline far longer than the answer: failing at the bound is what ends it.
        await withTimeouts({ callMs: 5_000 }, () =>
          withEnv(
            { CREDENTIAL_PROXY_LIMITS: JSON.stringify({ max_response_bytes: 4096 }) },
            async () => {
              await seedProxyIntegration(ctx, unauthenticated(big.url));
              const called = await call({ name: "read_media_file" });
              expect([called.status, called.body.code]).toEqual([
                502,
                "upstream_response_too_large",
              ]);
              expect(called.body.detail).toContain("more than 4096 bytes");
            },
          ),
        );
      } finally {
        big.stop();
      }
    });
  }

  it("resolves an event-stream answer its server keeps open", async () => {
    const sse = startFakeMcpServer({
      tools: [{ name: "read_media_file", result: { content: [PNG_IMAGE_CONTENT] } }],
      sse: true,
    });
    // In front of it: the same answers, each event stream left open once relayed.
    const held = startServer(async (req) => {
      const res = await fetch(sse.url, {
        method: req.method,
        headers: req.headers,
        body: await req.text(),
      });
      if (!res.headers.get("content-type")?.includes("text/event-stream")) return res;
      const reader = res.body!.getReader();
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) return new Promise<void>(() => {});
            controller.enqueue(value);
          },
        }),
        { status: res.status, headers: res.headers },
      );
    });
    try {
      await seedProxyIntegration(ctx, unauthenticated(held.url));
      // Buffering the stream would wait for its end, past the call's deadline: a 504.
      const called = await call({ name: "read_media_file" });
      expect(called.status).toBe(200);
      expect(called.body.result!.content).toEqual([PNG_IMAGE_CONTENT]);
    } finally {
      held.stop();
      sse.stop();
    }
  });

  describe("a redirect", () => {
    /** A relay to the shared server, recording each request's headers and body. */
    const startRecordingRelay = () => {
      const seen: { headers: Headers; body: string }[] = [];
      const relay = startServer(async (req) => {
        const body = await req.text();
        seen.push({ headers: req.headers, body });
        return fetch(server.url, { method: req.method, headers: req.headers, body });
      });
      return { ...relay, seen };
    };

    it("to the same host on another port keeps the body: the call succeeds", async () => {
      const redirecting = startServer(
        () => new Response(null, { status: 307, headers: { Location: server.url } }),
      );
      try {
        await seedProxyIntegration(ctx, unauthenticated(redirecting.url));
        const { status, body } = await call({ name: "read_media_file" });
        expect(status).toBe(200);
        expect(body.result!.content).toEqual([PNG_IMAGE_CONTENT]);
        expect(server.requests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
      } finally {
        redirecting.stop();
      }
    });

    for (const [host, sameHost] of [
      ["127.0.0.1", true],
      ["localhost", false],
    ] as const) {
      it(`to ${host} on another port strips the session id${sameHost ? ", keeping the body" : " and the body"}`, async () => {
        const relay = startRecordingRelay();
        const session = startFakeMcpServer({ tools: ["read_media_file"], sessionId: "sess-1" });
        // `initialize` answered with a session id; every later request redirected to the relay.
        const redirecting = startServer(async (req) => {
          const body = await req.text();
          if (body.includes('"initialize"')) {
            return fetch(session.url, { method: "POST", headers: req.headers, body });
          }
          return new Response(null, {
            status: 307,
            headers: { Location: `http://${host}:${relay.port}/mcp` },
          });
        });
        try {
          await seedProxyIntegration(ctx, unauthenticated(redirecting.url));
          const called = await call({ name: "read_media_file" });
          // The era probe precedes the session; every request after `initialize` is redirected.
          const inSession = relay.seen.filter((r) => !r.body.includes('"server/discover"'));
          expect(inSession.length).toBeGreaterThan(0);
          // Another origin, a port change included: the session id is never sent on.
          for (const request of inSession) {
            expect(request.headers.get("mcp-session-id")).toBeNull();
          }
          if (sameHost) {
            // The body follows a same-host redirect; this stateless server needs no session.
            expect(called.status).toBe(200);
            expect(relay.seen.some((r) => r.body.includes('"tools/call"'))).toBe(true);
          } else {
            // Another host gets neither the session nor the body: the call goes nowhere.
            expect([called.status, called.body.code]).toEqual(CROSS_HOST_OUTCOME);
            expect(inSession.every((r) => r.body === "")).toBe(true);
          }
        } finally {
          redirecting.stop();
          session.stop();
          relay.stop();
        }
      });
    }
  });

  it("answers a server host that does not resolve as the proxy does: 502 upstream_unresolvable", async () => {
    await seedProxyIntegration(ctx, unauthenticated("https://mcp.example.invalid/mcp"));
    const called = await call({ name: "read_media_file" });
    expect(called.status).toBe(502);
    expect(called.body.code).toBe("upstream_unresolvable");
    expect(called.body.detail).toBe(
      "The MCP server at https://mcp.example.invalid could not be resolved",
    );
    expect(called.proxyStatus).toContain("error=dns_error");
    // As on the proxied path, nothing sent from a first hop that does not resolve: a refusal.
    const listed = await list({ integration_package_id: ID });
    expect(listed.body.tools).toEqual([]);
    expect(listed.body.unlisted.map((entry) => entry.refusal.code)).toEqual([
      "upstream_unresolvable",
    ]);
    expect(await journal()).toEqual([]);
  });

  for (const sse of [false, true]) {
    it(`re-checks activation before each exchange: switched off during the handshake, no tools/call is sent${sse ? " (event streams)" : ""}`, async () => {
      const upstream = startFakeMcpServer({ tools: ["read_media_file"], sse });
      let initializing!: () => void;
      const initialized = new Promise<void>((resolve) => (initializing = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const sent: string[] = [];
      // `initialize` held until the test releases it; everything else relayed as is.
      const relay = startServer(async (req) => {
        const body = await req.text();
        sent.push(body);
        if (body.includes('"initialize"')) {
          initializing();
          await released;
        }
        return fetch(upstream.url, { method: req.method, headers: req.headers, body });
      });
      try {
        await seedProxyIntegration(ctx, unauthenticated(relay.url));
        const pending = call({ name: "read_media_file" });
        await initialized;
        await db
          .update(spacePackages)
          .set({ enabled: false })
          .where(eq(spacePackages.packageId, ID));
        release();
        const called = await pending;
        expect([called.status, called.body.code]).toEqual([404, "not_found"]);
        expect(called.body.detail).toContain("not active in this space");
        expect(sent.some((body) => body.includes('"tools/call"'))).toBe(false);
      } finally {
        relay.stop();
        upstream.stop();
      }
    });
  }

  it("lets a call proceed when an answered exchange's event stream breaks after its result", async () => {
    // The tool runs for 300 ms; `initialize`, answered in an event stream, is cut 50 ms later.
    const slow = startFakeMcpServer({
      tools: [{ name: "read_media_file", result: { content: [PNG_IMAGE_CONTENT] } }],
      delayMs: 300,
      delayedMethod: "tools/call",
    });
    const relay = startBreakingEventStreamRelay(slow.url, {
      method: "initialize",
      afterResult: true,
    });
    try {
      await seedProxyIntegration(ctx, unauthenticated(relay.url));
      const called = await call({ name: "read_media_file" });
      expect(called.status).toBe(200);
      expect(called.body.result!.content).toEqual([PNG_IMAGE_CONTENT]);
      expect(slow.requests.some((r) => r.body.includes('"tools/call"'))).toBe(true);
    } finally {
      relay.stop();
      slow.stop();
    }
  });

  it("answers at once when an event-stream answer breaks mid-read: 502 upstream_unreachable", async () => {
    const relay = startBreakingEventStreamRelay(server.url);
    try {
      await seedProxyIntegration(ctx, unauthenticated(relay.url));
      await withTimeouts({ callMs: 4_000 }, async () => {
        const started = Date.now();
        const called = await call({ name: "read_media_file" });
        expect([called.status, called.body.code]).toEqual([502, "upstream_unreachable"]);
        // The SDK swallows the stream's error: only failing the operation answers before 4 s.
        expect(Date.now() - started).toBeLessThan(2_000);
      });
      expect((await journal()).map((row) => row.outcome)).toEqual(["upstream_unreachable"]);
    } finally {
      relay.stop();
    }
  });

  for (const { answer, code, timesOut, start } of UNREADABLE_TOOL_ANSWERS) {
    it(`journals a call answered with ${answer} as its caller gets it: ${code}`, async () => {
      const deadline = holdDeadline();
      // Once the stream is open, and long enough for the platform to have read its status.
      const other = start("read_media_file", undefined, () => void setTimeout(deadline.pass, 300));
      try {
        await seedProxyIntegration(ctx, unauthenticated(other.url));
        await withTimeouts({ callMs: timesOut ? deadline.ms : 20_000 }, async () => {
          expect((await call({ name: "read_media_file" })).body.code).toBe(code);
        });
        expect(
          (await journal()).map((row) => [row.outcome, row.mcpMethod, row.toolName, row.toolError]),
        ).toEqual([[code, "tools/call", "read_media_file", null]]);
      } finally {
        deadline.restore();
        other.stop();
      }
    });
  }

  it("keeps the declared names when its server cannot be reached; a call is a journaled 502", async () => {
    await seedProxyIntegration(ctx, unauthenticated("http://127.0.0.1:9/mcp"));
    const listed = await list({ integration_package_id: ID });
    expect(listed.body.unlisted).toEqual([]);
    expect(listed.body.tools).toEqual([
      expect.objectContaining({ name: TOOL, catalog_unreadable: true }),
    ]);
    const called = await call({ name: "read_media_file" });
    expect([called.status, called.body.code]).toEqual([502, "upstream_unreachable"]);
    expect(called.proxyStatus).toContain("error=destination_unavailable");
    // Sent, as far as the platform can tell: each operation journaled.
    expect((await journal()).map((row) => row.outcome)).toEqual([
      "upstream_unreachable",
      "upstream_unreachable",
    ]);
  });

  it("answers a server that does not answer in time with 504 upstream_timeout, journaled", async () => {
    const deadline = holdDeadline();
    const slow = startFakeMcpServer({
      tools: ["read_media_file"],
      hold: { method: "tools/call", arrived: deadline.pass, until: new Promise(() => {}) },
    });
    try {
      await seedProxyIntegration(ctx, unauthenticated(slow.url));
      await withTimeouts({ callMs: deadline.ms }, async () => {
        const called = await call({ name: "read_media_file" });
        expect([called.status, called.body.code]).toEqual([504, "upstream_timeout"]);
      });
      expect((await journal()).map((row) => row.outcome)).toEqual(["upstream_timeout"]);
    } finally {
      deadline.restore();
      slow.stop();
    }
  });

  it.each([
    [401, undefined],
    [403, 'Bearer error="insufficient_scope", scope="files:read"'],
  ] as const)(
    "answers a server's %i asking for a credential as the integration unavailable, flagging nothing",
    async (rejectStatus, challenge) => {
      const guarded = startFakeMcpServer({
        tools: ["read_media_file"],
        bearer: "nope",
        rejectStatus,
        ...(challenge ? { challenge } : {}),
      });
      try {
        await seedProxyIntegration(ctx, unauthenticated(guarded.url));

        const called = await call({ name: "read_media_file" });
        expect(called.status).toBe(502);
        expect(called.body.code).toBe("upstream_authentication_required");
        expect(called.body.upstream_status).toBe(rejectStatus);
        expect(called.proxyStatus).toBe(
          `appstrate; error=http_protocol_error; received-status=${rejectStatus}`,
        );
        expect(called.body.detail).toContain("declares no authentication");
        const listed = await list({ integration_package_id: ID });
        expect(listed.body.unlisted).toEqual([
          expect.objectContaining({
            integration_package_id: ID,
            refusal: expect.objectContaining({
              code: "upstream_authentication_required",
              upstream_status: rejectStatus,
            }),
          }),
        ]);
        expect(listed.body.not_ready).toEqual([]);
        expect(guarded.authorizations.every((a) => a === null)).toBe(true);
        const [connections] = await db.select({ n: count() }).from(integrationConnections);
        expect(connections!.n).toBe(0);
        expect((await journal()).map((row) => row.outcome)).toContain(String(rejectStatus));
      } finally {
        guarded.stop();
      }
    },
  );

  it("answers a bare 403 as bad_gateway: a refusal, not a request for a credential", async () => {
    const forbidden = startFakeMcpServer({
      tools: ["read_media_file"],
      bearer: "nope",
      rejectStatus: 403,
    });
    try {
      await seedProxyIntegration(ctx, unauthenticated(forbidden.url));
      const called = await call({ name: "read_media_file" });
      expect([called.status, called.body.code]).toEqual([502, "bad_gateway"]);
      expect(called.proxyStatus).toBe("appstrate; error=http_protocol_error; received-status=403");
    } finally {
      forbidden.stop();
    }
  });

  it("keeps the connection path for an integration declaring an auth the caller has no connection of", async () => {
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        url: server.url,
        tools_policy: { read_media_file: {} },
        auths: { api_key: bearerApiKeyAuth([`${server.origin}/**`]) },
      }),
    );

    const listed = await list();
    expect(listed.body.tools).toEqual([]);
    expect(listed.body.not_ready).toEqual([
      expect.objectContaining({
        integration_package_id: ID,
        proxy_connection: expect.objectContaining({ status: "none" }),
      }),
    ]);
    const called = await call({ name: "read_media_file" });
    expect([called.status, called.body.code]).toEqual([404, "credential_not_found"]);
    expect(server.requests).toEqual([]);
  });
  describe("says why it offers no tool", () => {
    /** Declares no tool: every tool it offers is one its server lists. */
    const undeclaring = (url = server.url): IntegrationManifest =>
      remoteIntegrationManifest({ name: ID, displayName: "Files", url });
    const none = { unreachable: [], pending_approval: [], unpublished: [] };

    it("names a server that did not answer the listing, with the cause", async () => {
      // Nothing listens there.
      await seedProxyIntegration(ctx, undeclaring("http://127.0.0.1:9/mcp"));

      const { status, body } = await list();
      expect(status).toBe(200);
      expect(body.tools).toEqual([]);
      expect(body.unlisted).toEqual([]);
      expect(body).toMatchObject({
        ...none,
        unreachable: [{ integration_package_id: ID, listing_failure: "upstream_unreachable" }],
      });
    });

    it("counts the tools its server lists that the organization has yet to approve", async () => {
      await seedProxyIntegration(ctx, undeclaring());

      const { body } = await list();
      expect(body.tools).toEqual([]);
      expect(body).toMatchObject({
        ...none,
        pending_approval: [{ integration_package_id: ID, tools: 2 }],
      });
    });

    it("offers a declared tool and counts only the others", async () => {
      await seedProxyIntegration(ctx, unauthenticated());

      const { body } = await list();
      expect(body.tools.map((tool) => tool.name)).toEqual([TOOL]);
      expect(body).toMatchObject({
        ...none,
        pending_approval: [{ integration_package_id: ID, tools: 1 }],
      });
    });

    it("counts none on a catalog open to undeclared tools", async () => {
      await seedProxyIntegration(
        ctx,
        remoteIntegrationManifest({ name: ID, url: server.url, allowUndeclaredTools: true }),
      );

      const { body } = await list();
      expect(body.tools.map((tool) => tool.remote_name)).toEqual(["read_media_file", "write_file"]);
      expect(body).toMatchObject(none);
    });

    it("names an active integration with no published version, and reads no server", async () => {
      await seedPackage({
        id: ID,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: undeclaring(),
      });
      await db
        .insert(spacePackages)
        .values({ enabled: true, spaceId: ctx.defaultSpaceId, packageId: ID });

      const queries: Record<string, string>[] = [{}, { integration_package_id: ID }];
      for (const query of queries) {
        const { status, body } = await list(query);
        expect(status).toBe(200);
        expect(body.tools).toEqual([]);
        expect(body).toMatchObject({ ...none, unpublished: [ID] });
      }
      expect(server.requests).toEqual([]);
      // A listing by name resolves one tool: it reports no integration.
      expect((await list({ name: TOOL })).body).toMatchObject(none);
    });
  });
});
