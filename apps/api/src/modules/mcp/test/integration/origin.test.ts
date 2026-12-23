// SPDX-License-Identifier: Apache-2.0

/**
 * The Origin rule of the platform's MCP endpoints, over the real app: a request a trusted web
 * origin sent, or one that names none, is served; any other is a 403 before a tool runs, on the
 * organization's endpoint and on a space's, in both protocol eras. The rule comes first: the
 * credential, the method and the scopes of a refused request are not looked at.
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
  mcpModernRpc,
  mcpPath,
  mintMcpInstanceToken,
  MCP_ACCEPT,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";

const app = getTestApp();
await registerTestPlatformApp();

const CREATE_SPACE = {
  name: "invoke_operation",
  arguments: { operation_id: "createSpace", body: { name: "From a page" } },
};

const ERAS = {
  "2025": (headers: Record<string, string>) =>
    app.request(mcpPath(headers), {
      method: "POST",
      headers: { ...mcpHeaders(headers), "content-type": "application/json", Accept: MCP_ACCEPT },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: CREATE_SPACE }),
    }),
  "2026-07-28": async (headers: Record<string, string>) =>
    (await mcpModernRpc(app)(headers, "tools/call", CREATE_SPACE)).response,
};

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

  for (const [era, send] of Object.entries(ERAS)) {
    for (const [endpoint, headersOf] of Object.entries(ENDPOINTS)) {
      it(`${endpoint} endpoint, ${era}: an untrusted Origin is a 403 and no tool runs`, async () => {
        const before = await spaceCount();
        for (const origin of ["https://elsewhere.test", "null"]) {
          await expectOriginRefusal(await send({ ...headersOf(ctx), Origin: origin }));
        }
        expect(await spaceCount()).toBe(before);
      });
    }

    it(`${era}: a request without Origin and one of the app's own origin are served`, async () => {
      const before = await spaceCount();
      expect((await send(orgOnlyHeaders(ctx))).status).toBe(200);
      const own = await send({ ...orgOnlyHeaders(ctx), Origin: getEnv().APP_URL });
      expect(own.status).toBe(200);
      expect(await spaceCount()).toBe(before + 2);
    });
  }

  for (const [endpoint, headersOf] of Object.entries(ENDPOINTS)) {
    it(`${endpoint} endpoint: the refusal comes before the credential, the method and the scopes`, async () => {
      const path = mcpPath(headersOf(ctx));
      const readOnly = await mintMcpInstanceToken(app, ctx, { scope: "openid mcp:read" });
      const call = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: CREATE_SPACE,
      });
      const requests: Array<[number, RequestInit]> = [
        [401, { method: "POST", body: call }],
        [401, { method: "POST", body: call, headers: { Authorization: "Bearer not-a-token" } }],
        [405, { method: "GET", headers: mcpHeaders(headersOf(ctx)) }],
      ];
      // The token is bound to the organization's resource, not to a space's.
      if (endpoint === "organization") {
        const headers = { Authorization: `Bearer ${readOnly}` };
        requests.push([403, { method: "POST", body: call, headers }]);
      }
      for (const [otherwise, init] of requests) {
        const from = (origin: Record<string, string>) =>
          app.request(path, {
            ...init,
            headers: {
              "content-type": "application/json",
              Accept: MCP_ACCEPT,
              ...(init.headers as Record<string, string> | undefined),
              ...origin,
            },
          });
        await expectOriginRefusal(await from({ Origin: "https://elsewhere.test" }));

        for (const origin of [{}, { Origin: getEnv().APP_URL }] as Record<string, string>[]) {
          const res = await from(origin);
          expect(res.status).toBe(otherwise);
          if (otherwise === 405) continue;
          expect(res.headers.get("WWW-Authenticate")).toStartWith("Bearer ");
        }
      }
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
