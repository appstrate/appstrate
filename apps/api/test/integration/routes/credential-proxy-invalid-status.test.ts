// SPDX-License-Identifier: Apache-2.0

/**
 * An upstream that answers with a status no HTTP response can carry (`999`), through both doors of
 * the credential proxy: the raw `/proxy` route relays it as a 502 with its headers and body,
 * whatever the credential's placement, and a typed tool of a remote MCP server answers the
 * server's fault. `Proxy-Status` and the call journal keep the status the upstream sent.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { clearAllCachesLocally } from "@appstrate/core/cache";
import { forgetProtocolEras } from "@appstrate/mcp-transport/testing";
import { getTestApp } from "../../helpers/app.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { drainJournal, journaledCalls } from "../../helpers/connection-calls.ts";
import {
  bearerApiKeyAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { startInvalidStatusUpstream } from "../../helpers/invalid-status-upstream.ts";
import { flushRedis } from "../../helpers/redis.ts";
import { seedApiKey } from "../../helpers/seed.ts";
import { allowLoopbackOAuthEgress } from "../../helpers/strict-authorization-server.ts";

const ID = "@acme/guarded";

describe("an upstream status no HTTP response can carry, through the credential proxy", () => {
  const upstream = startInvalidStatusUpstream();
  const mcpUrl = `${upstream.origin}/mcp`;
  const inHeader = bearerApiKeyAuth([`${upstream.origin}/**`]);
  const inQuery = {
    ...inHeader,
    delivery: { http: { in: "query" as const, name: "key", value: "{$credential.token}" } },
  };
  let ctx: TestContext;
  let apiKey: string;
  let restoreEgress: () => void;

  beforeAll(() => {
    restoreEgress = allowLoopbackOAuthEgress();
  });
  afterAll(() => {
    upstream.stop();
    restoreEgress();
  });
  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    clearAllCachesLocally();
    forgetProtocolEras();
    ctx = await createTestContext({ orgSlug: "guarded" });
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["credential-proxy:call-own"],
    });
    apiKey = key.rawKey;
  });
  afterEach(drainJournal);

  const request = (path: string, headers: Record<string, string>, body?: unknown) =>
    getTestApp().request(`/api/credential-proxy/${path}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Org-Id": ctx.orgId,
        "X-Space-Id": ctx.defaultSpaceId,
        ...headers,
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const seed = async (manifest: IntegrationManifest) => {
    await seedProxyIntegration(ctx, manifest);
    if (manifest.auths) await seedProxyConnection(ctx, ID, "api_key", { token: "s3cret" });
  };
  const outcomes = async () => (await journaledCalls(ctx, ID)).map((row) => row.outcome);

  it.each([
    ["in a header", inHeader, {}],
    ["in a header, the response streamed", inHeader, { "X-Stream-Response": "1" }],
    ["in the query", inQuery, {}],
  ])("/proxy relays it as a 502, the credential %s", async (_placement, auth, headers) => {
    await seed(localIntegrationManifest({ name: ID, auths: { api_key: auth } }));
    const res = await request("proxy", {
      "X-Integration-Id": ID,
      "X-Target": `${upstream.origin}/items`,
      "X-Session-Id": crypto.randomUUID(),
      ...headers,
    });
    expect(res.status).toBe(502);
    expect(res.headers.get("x-why")).toBe("bot");
    expect(await res.text()).toBe("no");
    expect(res.headers.get("proxy-status")).toBe("appstrate; received-status=999");
    expect(await outcomes()).toEqual(["999"]);
  });

  it.each([
    ["with a connection", { api_key: inHeader }],
    ["without authentication", undefined],
  ])("a remote MCP server's tool answers it as the server's fault, %s", async (_access, auths) => {
    await seed(
      remoteIntegrationManifest({
        name: ID,
        url: mcpUrl,
        tools_policy: { search: {} },
        ...(auths ? { auths } : {}),
      }),
    );
    const res = await request(
      "tools/call",
      { "Content-Type": "application/json" },
      { integration_package_id: ID, name: "search", arguments: {} },
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: "bad_gateway" });
    expect(res.headers.get("proxy-status")).toBe(
      "appstrate; error=http_protocol_error; received-status=999",
    );
    expect(await outcomes()).toEqual(["999"]);
  });
});
