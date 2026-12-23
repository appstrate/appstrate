// SPDX-License-Identifier: Apache-2.0

/**
 * The Origin rule of the platform's MCP endpoints, over the real app, on the organization's
 * endpoint and on a space's. A request that relies on the session cookie is a 403 from an untrusted
 * origin, before its credential and its method are looked at. Any other is judged by its bearer
 * alone: its origin changes nothing.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { spaces } from "@appstrate/db/schema";
import { getEnv } from "@appstrate/env";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { db, truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  mcpAuthHeaders,
  mcpHeaders,
  mcpPath,
  mintMcpInstanceToken,
  MCP_ACCEPT,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { seedApiKey } from "../../../../../test/helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

const callOf = (name: string, args: Record<string, unknown> = {}) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });

const CREATE_SPACE = callOf("invoke_operation", {
  operation_id: "createSpace",
  body: { name: "From a page" },
});

const UNTRUSTED = ["https://elsewhere.test", "null"];

const send = (path: string, headers: Record<string, string>, body = CREATE_SPACE) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: MCP_ACCEPT, ...headers },
    body,
  });

/** The refusal of the Origin rule. */
async function expectOriginRefusal(res: Response) {
  expect(res.status).toBe(403);
  // The caller's credential is not what was refused: no challenge to act on.
  expect(res.headers.get("WWW-Authenticate")).toBeNull();
  expect(await res.json()).toEqual({
    jsonrpc: "2.0",
    error: { code: -32000, message: expect.any(String) },
  });
}

const ENDPOINTS = { organization: orgOnlyHeaders, space: mcpAuthHeaders };

describe("Origin of an MCP request", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "mcporigin" });
  });

  const spaceCount = async () =>
    (await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, ctx.orgId))).length;

  for (const [endpoint, headersOf] of Object.entries(ENDPOINTS)) {
    describe(`${endpoint} endpoint`, () => {
      const path = () => mcpPath(headersOf(ctx));
      const session = () => mcpHeaders(headersOf(ctx));

      it("refuses a cookie without a bearer from an untrusted Origin, and no tool runs", async () => {
        const before = await spaceCount();
        for (const Origin of UNTRUSTED) {
          await expectOriginRefusal(await send(path(), { ...session(), Origin }));
          for (const Authorization of ["Bearer", "Basic dXNlcjpwYXNz"]) {
            await expectOriginRefusal(await send(path(), { ...session(), Authorization, Origin }));
          }
        }
        expect(await spaceCount()).toBe(before);
      });

      it("refuses it before the session and the method are looked at", async () => {
        const requests: Array<[number, string, Record<string, string>]> = [
          [401, "POST", { Cookie: "unknown=1" }],
          [405, "GET", session()],
        ];
        for (const [otherwise, method, headers] of requests) {
          const from = (origin: Record<string, string>) =>
            app.request(path(), { method, headers: { ...headers, ...origin } });
          await expectOriginRefusal(await from({ Origin: UNTRUSTED[0]! }));
          expect((await from({ Origin: getEnv().APP_URL })).status).toBe(otherwise);
          expect((await from({})).status).toBe(otherwise);
        }
      });

      it("serves the session cookie without Origin and from the app's own origin", async () => {
        const before = await spaceCount();
        expect((await send(path(), session())).status).toBe(200);
        const own = await send(path(), { ...session(), Origin: getEnv().APP_URL });
        expect(own.status).toBe(200);
        expect(await spaceCount()).toBe(before + 2);
      });

      it("serves a valid access token or API key from any Origin, beside a cookie or not", async () => {
        const token = await mintMcpInstanceToken(app, ctx);
        const { rawKey } = await seedApiKey({
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          scopes: ["mcp:read", "mcp:invoke"],
        });
        for (const bearer of [token, rawKey]) {
          for (const Origin of UNTRUSTED) {
            for (const cookie of [{}, { Cookie: ctx.cookie }] as Record<string, string>[]) {
              const headers = { ...cookie, Authorization: `Bearer ${bearer}`, Origin };
              const res = await send(path(), headers, callOf("get_me"));
              expect(res.status).toBe(200);
              const { result } = (await res.json()) as JsonRpcEnvelope;
              expect(result?.content).toBeArray();
              expect(result?.isError).not.toBe(true);
            }
          }
        }
      });

      it("challenges an invalid bearer and a request without credential, whatever the Origin", async () => {
        const before = await spaceCount();
        for (const headers of [
          {},
          { Authorization: "Bearer not-a-token" },
          { Authorization: "Bearer not-a-token", Cookie: ctx.cookie },
        ] as Record<string, string>[]) {
          for (const Origin of UNTRUSTED) {
            const res = await send(path(), { ...headers, Origin });
            expect(res.status).toBe(401);
            expect(res.headers.get("WWW-Authenticate")).toMatch(/^Bearer .*resource_metadata=/);
          }
        }
        expect(await spaceCount()).toBe(before);
      });
    });
  }

  it("leaves the preflight of a page to the CORS policy, which answers it without a credential", async () => {
    const res = await app.request(mcpPath(orgOnlyHeaders(ctx)), {
      method: "OPTIONS",
      headers: { Origin: getEnv().APP_URL, "Access-Control-Request-Method": "POST" },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).not.toBeNull();
  });

  it("leaves the discovery documents, which are not MCP connections, readable from any origin", async () => {
    const res = await app.request(
      `/.well-known/oauth-protected-resource${mcpPath(orgOnlyHeaders(ctx))}`,
      { headers: { Origin: "https://elsewhere.test" } },
    );
    expect(res.status).toBe(200);
  });
});
