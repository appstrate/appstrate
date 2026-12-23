// SPDX-License-Identifier: Apache-2.0

/**
 * The Origin rule of the platform's MCP endpoints, over the real app: a request a trusted web
 * origin sent, or one that names none, is served; any other is a 403 before a tool runs, on the
 * organization's endpoint and on a space's, in both protocol eras.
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
          const res = await send({ ...headersOf(ctx), Origin: origin });
          expect(res.status).toBe(403);
          // The caller's scopes are not what was refused: no challenge to act on.
          expect(res.headers.get("WWW-Authenticate")).toBeNull();
          expect(await res.json()).toEqual({
            jsonrpc: "2.0",
            error: { code: -32000, message: expect.any(String) },
          });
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
});
