// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings is an operation like its space twins: the
 * session, a minted MCP instance token re-entering through `invoke_operation`'s in-process
 * dispatch and the chat's loopback bearer all reach it, under the same rule
 * (`org-agents:configure` for an agent's write), and only a credential unconfined to spaces writes
 * it: the level governs every space.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import { seedAgent } from "../../../../../test/helpers/seed.ts";
import { internalDispatchHeader } from "../../../../lib/internal-dispatch.ts";
import { getMcpOrgResourceUri, getMcpSpaceResourceUri } from "../../../../lib/audiences.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import { getCatalog } from "../../catalog.ts";
import mcpModule from "../../index.ts";

const app = getTestApp();
await registerTestPlatformApp();

const AGENT = "@acme/agent";
const REDIRECT_URI = "http://localhost:9918/callback";

/** A real MCP instance token for `ctx.user` (DCR client, authorization-code flow, MCP audience). */
async function mintInstanceToken(
  ctx: TestContext,
  resource = getMcpOrgResourceUri(ctx.orgId),
): Promise<string> {
  const registered = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP client (org package settings)",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const { token } = await authorizationCodeFlow(app, {
    cookie: ctx.cookie,
    clientId,
    redirectUri: REDIRECT_URI,
    scope: "openid mcp:read mcp:invoke",
    resource,
  });
  return String(token.access_token);
}

describe("the organization's package settings, through every door", () => {
  let ctx: TestContext;

  const patch = (headers: Record<string, string>, body: unknown) =>
    app.request(`/api/org-packages/${AGENT}/settings`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const storedSize = async () => {
    const [row] = await db
      .select({ runSize: orgPackageSettings.runSize })
      .from(orgPackageSettings)
      .where(and(eq(orgPackageSettings.orgId, ctx.orgId), eq(orgPackageSettings.packageId, AGENT)));
    return row?.runSize ?? null;
  };

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "acme" });
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
    await seedAgent({
      id: AGENT,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: { name: AGENT, version: "0.1.0", type: "agent" },
    });
  });

  it("lists the read and the write as operations", () => {
    const operations = getCatalog().operations;
    expect(operations.has("getOrgPackageSettings")).toBe(true);
    expect(operations.has("updateOrgPackageSettings")).toBe(true);
  });

  it("lets an owner's MCP instance token write and read through the dispatch", async () => {
    const [name, value] = internalDispatchHeader();
    const headers = {
      Authorization: `Bearer ${await mintInstanceToken(ctx)}`,
      "X-Org-Id": ctx.orgId,
      [name]: value,
    };
    const res = await patch(headers, { run_size: "s" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedSize()).toBe("s");
    const read = await app.request(`/api/org-packages/${AGENT}/settings`, { headers });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { run_size: string }).run_size).toBe("s");
  });

  it("holds the chat's loopback bearer to the permission it carries", async () => {
    const without = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["agents:read", "org-integrations:configure"],
    });
    const refused = await patch(without, { run_size: "s" });
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await storedSize()).toBeNull();

    const holding = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["agents:read", "org-agents:configure"],
    });
    const res = await patch(holding, { run_size: "m" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedSize()).toBe("m");

    // A conversation limited to a space does not write a level governing every space.
    const limited = loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["agents:read", "org-agents:configure"],
      spaceIds: [ctx.defaultSpaceId],
    });
    expect((await patch(limited, { run_size: "l" })).status).toBe(403);
    expect(await storedSize()).toBe("m");
  });

  /** `operationId` on an MCP endpoint (the default space's pinned one unless named), relayed. */
  async function invokeOn(
    token: string,
    operationId: string,
    body?: unknown,
    endpoint = `/api/mcp/o/${ctx.orgId}/s/${ctx.defaultSpaceId}`,
  ) {
    const res = await app.request(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
        Accept: MCP_ACCEPT,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "invoke_operation",
          arguments: {
            operation_id: operationId,
            path_params: { scope: "@acme", name: "agent" },
            ...(body === undefined ? {} : { body }),
          },
        },
      }),
    });
    const envelope = (await res.json()) as JsonRpcEnvelope;
    const content = envelope.result?.content as Array<{ text: string }>;
    return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
  }

  it("refuses an owner's token pinned to a space the write, and lets it read what the space reads", async () => {
    const spaceBound = await mintInstanceToken(
      ctx,
      getMcpSpaceResourceUri(ctx.orgId, ctx.defaultSpaceId),
    );
    const orgBound = await mintInstanceToken(ctx);
    for (const token of [spaceBound, orgBound]) {
      const refused = await invokeOn(token, "updateOrgPackageSettings", { run_size: "s" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(await storedSize()).toBeNull();
      const read = await invokeOn(token, "getOrgPackageSettings");
      expect(read.status, JSON.stringify(read.body)).toBe(200);
    }
    // The same organization-bound token on the organization's endpoint writes.
    const written = await invokeOn(
      orgBound,
      "updateOrgPackageSettings",
      { run_size: "s" },
      `/api/mcp/o/${ctx.orgId}`,
    );
    expect(written.status, JSON.stringify(written.body)).toBe(200);
    expect(await storedSize()).toBe("s");
  });
});
