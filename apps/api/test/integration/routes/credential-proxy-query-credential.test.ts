// SPDX-License-Identifier: Apache-2.0

/**
 * An API key delivered as a query parameter through the platform's credential proxy: the raw
 * `/proxy` route and the typed tools of a remote MCP server. The upstreams listen on loopback
 * (the operator's `EGRESS_ALLOW_INTERNAL_HOSTS` opt-in), so what is asserted crossed a socket.
 */

import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { connectionCalls, integrationConnections } from "@appstrate/db/schema";
import { integrationManifestSchema, type IntegrationManifest } from "@appstrate/core/integration";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import { getEnv } from "@appstrate/env";
import { drainAudits } from "../../../src/services/audit.ts";
import { logger } from "../../../src/lib/logger.ts";
import { getTestApp } from "../../helpers/app.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedApiKey } from "../../helpers/seed.ts";
import { startFakeMcpServer } from "../../helpers/fake-mcp-server.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";
import {
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import {
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const KEY = "qu3ry/k+y";
const SENT = "key=qu3ry%2Fk%2By";
const LEAK = /qu3ry/i;
const ID = "@querykey/maps";

/** `manifest` with its `api_key` auth delivered as `?key=`. */
function keyInQuery(manifest: IntegrationManifest): IntegrationManifest {
  const auth = manifest.auths!.api_key!;
  return {
    ...manifest,
    auths: {
      api_key: {
        ...auth,
        delivery: { http: { in: "query", name: "key", value: "{$credential.api_key}" } },
      },
    },
  } as unknown as IntegrationManifest;
}

/** Reads a stored `in: "query"` whatever the write-side validator accepts: not under test here. */
function readQueryDelivery() {
  const parse = integrationManifestSchema.safeParse.bind(integrationManifestSchema);
  return spyOn(integrationManifestSchema, "safeParse").mockImplementation((raw) => {
    const manifest = structuredClone(raw) as IntegrationManifest;
    const http = manifest.auths?.api_key?.delivery?.http as { in?: string } | undefined;
    if (http?.in !== "query") return parse(raw);
    http.in = "header";
    const parsed = parse(manifest);
    return parsed.success ? { ...parsed, data: keyInQuery(parsed.data) } : parsed;
  });
}

describe("a key delivered in the query, through the credential proxy", () => {
  let ctx: TestContext;
  let apiKey: string;
  let restoreEgress: () => void;
  let manifestRead: ReturnType<typeof readQueryDelivery>;
  let requested: string[] = [];
  let answer: (url: URL) => Response = () => new Response("ok");
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      requested.push(req.url);
      return answer(new URL(req.url));
    },
  });
  const origin = `http://127.0.0.1:${upstream.port}`;
  const levels = ["debug", "info", "warn", "error"] as const;
  let logs: Array<ReturnType<typeof spyOn>> = [];

  beforeAll(() => {
    restoreEgress = allowLoopbackOAuthEgress();
    manifestRead = readQueryDelivery();
  });
  afterAll(() => {
    upstream.stop(true);
    manifestRead.mockRestore();
    restoreEgress();
  });

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    clearAllCachesLocally();
    forgetProtocolEras();
    requested = [];
    answer = () => new Response("ok");
    ctx = await createTestContext({ orgSlug: "querykey" });
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["credential-proxy:call-own"],
    });
    apiKey = key.rawKey;
    logs = levels.map((level) => spyOn(logger, level));
  });

  afterEach(async () => {
    await drainAudits(5_000);
    const logged = Bun.inspect(
      logs.map((spy) => spy.mock.calls),
      { depth: 10 },
    );
    const rows = await db.select().from(connectionCalls);
    for (const spy of logs) spy.mockRestore();
    expect(logged).not.toMatch(LEAK);
    expect(JSON.stringify(rows)).not.toMatch(LEAK);
  });

  async function seedMaps(authorizedUris = [`${origin}/**`], key = KEY): Promise<string> {
    await seedProxyIntegration(
      ctx,
      keyInQuery(
        localIntegrationManifest({
          name: ID,
          auths: { api_key: { type: "api_key", authorizedUris } },
        }),
      ),
    );
    return seedProxyConnection(ctx, ID, "api_key", { api_key: key });
  }

  const headers = (extra: Record<string, string>) => ({
    Authorization: `Bearer ${apiKey}`,
    "X-Org-Id": ctx.orgId,
    "X-Space-Id": ctx.defaultSpaceId,
    ...extra,
  });
  const call = (target: string, extra: Record<string, string> = {}) =>
    getTestApp().request("/api/credential-proxy/proxy", {
      headers: headers({
        "X-Integration-Id": ID,
        "X-Target": target,
        "X-Session-Id": crypto.randomUUID(),
        ...extra,
      }),
    });
  const outcomes = async () => {
    await drainAudits(5_000);
    return (await db.select().from(connectionCalls)).map((row) => row.outcome);
  };

  it("reaches an exact authorized_uris entry, over the caller's own parameter", async () => {
    await seedMaps([`${origin}/geocode`]);
    expect((await call(`${origin}/geocode`)).status).toBe(200);
    expect(requested).toEqual([`${origin}/geocode?${SENT}`]);
    expect(await outcomes()).toEqual(["200"]);
  });

  it("replaces the caller's parameter and keeps the others' bytes", async () => {
    await seedMaps();
    await call(`${origin}/geocode?key=mine&q=a+b&r=%7e`);
    expect(requested).toEqual([`${origin}/geocode?q=a+b&r=%7e&${SENT}`]);
  });

  it("refuses a call under an allowlist that leaves the host open, nothing sent", async () => {
    await seedMaps([`${origin}/**`, "http://**"]);
    const res = await call(`${origin}/geocode`);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("credential_exfiltration_refused");
    expect(requested).toEqual([]);
  });

  it("hands an off-allowlist redirect back unfollowed, its Location masked", async () => {
    await seedMaps();
    answer = (url) =>
      new Response(null, {
        status: 302,
        headers: { location: `https://files.example.net/x${url.search}&sig=1` },
      });
    const res = await call(`${origin}/geocode?page=1`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://files.example.net/x?page=1&key=REDACTED&sig=1",
    );
    expect(requested).toHaveLength(1);
  });

  it("follows a same-origin redirect that echoes the pair, the key sent once", async () => {
    await seedMaps();
    answer = (url) =>
      url.pathname === "/geocode"
        ? new Response(null, { status: 302, headers: { location: `/v2${url.search}` } })
        : new Response("ok");
    expect((await call(`${origin}/geocode?page=1`)).status).toBe(200);
    expect(requested[1]).toBe(`${origin}/v2?page=1&${SENT}`);
  });

  it("streams a body through", async () => {
    await seedMaps();
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            for (const part of ["a", "b", "c"]) {
              controller.enqueue(new TextEncoder().encode(part));
              await Bun.sleep(5);
            }
            controller.close();
          },
        }),
      );
    const res = await call(`${origin}/geocode`, { "X-Stream-Response": "1" });
    expect(await res.text()).toBe("abc");
  });

  it("fails a body cut mid-stream without the key, streamed or buffered", async () => {
    const cut = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\npart");
          setTimeout(() => socket.terminate(), 20);
        },
      },
    });
    try {
      const target = `http://127.0.0.1:${cut.port}/geocode`;
      await seedMaps([target]);
      const streamed = await call(target, { "X-Stream-Response": "1" });
      const err = await streamed.text().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(Bun.inspect(err)).not.toMatch(LEAK);

      const buffered = await call(target);
      expect(buffered.status).toBe(502);
      expect(await buffered.text()).not.toMatch(LEAK);
    } finally {
      cut.stop(true);
    }
  });

  it("answers a refused connection without the key", async () => {
    await seedMaps(["http://127.0.0.1:9/**"]);
    const res = await call("http://127.0.0.1:9/geocode");
    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).toContain("upstream_unreachable");
    expect(body).not.toMatch(LEAK);
    expect(await outcomes()).toEqual(["upstream_unreachable"]);
  });

  it("rejects the connection on repeated 401s, as for a header key", async () => {
    const connectionId = await seedMaps();
    await db
      .update(integrationConnections)
      .set({ refreshFailureCount: getEnv().INTEGRATION_REFRESH_MAX_FAILURES - 1 })
      .where(eq(integrationConnections.id, connectionId));
    answer = () => new Response("bad key", { status: 401 });
    expect((await call(`${origin}/geocode`)).status).toBe(401);
    const [row] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId));
    expect(row!.needsReconnection).toBe(true);
  });

  it("refuses a key percent-encoding cannot write, nothing sent", async () => {
    await seedMaps(undefined, "qu3ry\ud800");
    const res = await call(`${origin}/geocode`);
    const body = await res.text();
    expect(body).toContain("credential_unusable");
    expect(body).not.toMatch(LEAK);
    expect(requested).toEqual([]);
  });

  it("lists and calls the tools of a remote MCP server whose key is a query parameter", async () => {
    const server = startFakeMcpServer({ tools: ["search"] });
    try {
      await seedProxyIntegration(
        ctx,
        keyInQuery(
          remoteIntegrationManifest({
            name: ID,
            url: server.url,
            tools_policy: { search: {} },
            auths: { api_key: { type: "api_key", authorizedUris: [server.url] } },
          }),
        ),
      );
      await seedProxyConnection(ctx, ID, "api_key", { api_key: KEY });
      const listed = await getTestApp().request("/api/credential-proxy/tools", {
        headers: headers({}),
      });
      const listing = await listed.text();
      expect(listing).toContain("querykey_maps__search");
      const res = await getTestApp().request("/api/credential-proxy/tools/call", {
        method: "POST",
        headers: headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ integration_package_id: ID, name: "search", arguments: { q: "x" } }),
      });
      expect(res.status).toBe(200);
      expect(listing + (await res.text())).not.toMatch(LEAK);
      expect(new Set(server.requests.map((r) => r.url))).toEqual(
        new Set([`${server.url}?${SENT}`]),
      );
      expect(server.requests.some((r) => r.headers.has("authorization"))).toBe(false);
      expect(await outcomes()).toContain("200");
    } finally {
      server.stop();
    }
  });
});
