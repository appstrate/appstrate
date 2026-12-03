// SPDX-License-Identifier: Apache-2.0

/**
 * `/api/org-packages/{scope}/{name}/settings` through `invoke_operation`, with a real minted MCP
 * instance token and the chat loopback bearer. The verdict is the REST pipeline's (the handler's
 * `assertOrgSettingsAccess`): an owner is allowed, a member holds no org-level configure
 * permission and is refused, exactly as REST refuses it. The routes are in the catalog (only the
 * tool-policy writes of `/api/org-integrations` are dashboard-only).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  memberContext,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import { seedAgent, seedSpaceGrant } from "../../../../../test/helpers/seed.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { getMcpOrgResourceUri } from "../../../../lib/audiences.ts";
import { overrideJwks } from "../../../oidc/services/enduser-token.ts";
import { resetOidcGuardsLimiters } from "../../../oidc/auth/guards.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import mcpModule from "../../index.ts";
import { mintMcpLoopbackToken } from "../../../../../../../packages/module-chat/src/loopback-auth.ts";

const app = getTestApp();
await registerTestPlatformApp();

const REDIRECT_URI = "http://localhost:9919/callback";
const AGENT_ID = "@mcpsettings/agent";

describe("organization package settings through invoke_operation", () => {
  let owner: TestContext;
  let member: TestContext;
  let endpoint: string;

  async function mintToken(ctx: TestContext): Promise<string> {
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
      resource: getMcpOrgResourceUri(owner.orgId),
    });
    return String(token.access_token);
  }

  function loopback(ctx: TestContext, orgRole: "owner" | "member"): string {
    return mintMcpLoopbackToken({
      userId: ctx.user.id,
      name: ctx.user.name,
      email: ctx.user.email,
      orgId: owner.orgId,
      orgRole,
      // The resolved set a conversation embeds: an owner holds the org-level grants, a member none.
      permissions:
        orgRole === "owner"
          ? ["mcp:read", "mcp:invoke", "org-agents:configure", "org-integrations:configure"]
          : ["mcp:read", "mcp:invoke"],
      spaceIds: [owner.defaultSpaceId],
      originSpaceId: owner.defaultSpaceId,
      restricted: false,
    });
  }

  /** The verdict `invoke_operation` relays: the REST status and body. */
  async function invoke(
    token: string,
    operation: "getOrgPackageSettings" | "updateOrgPackageSettings",
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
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
            operation_id: operation,
            path_params: { scope: "@mcpsettings", name: "agent" },
            ...(body ? { body } : {}),
          },
        },
      }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const envelope = JSON.parse(text) as JsonRpcEnvelope;
    const content = envelope.result?.content as Array<{ text: string }>;
    return JSON.parse(content[0]!.text) as { status: number; body: Record<string, unknown> };
  }

  async function restPatch(ctx: TestContext, body: unknown): Promise<number> {
    const res = await app.request("/api/org-packages/@mcpsettings/agent/settings", {
      method: "PATCH",
      headers: { Cookie: ctx.cookie, "X-Org-Id": owner.orgId, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.status;
  }

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
    overrideJwks(null);
    owner = await createTestContext({ orgSlug: "mcpsettings" });
    await mcpModule.events!.onOrgCreate!(owner.orgId, owner.user.email);
    member = await memberContext(owner, "member");
    await seedSpaceGrant({
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: member.user.id,
      permissions: ["mcp:read", "mcp:invoke"],
    });
    await seedAgent({
      id: AGENT_ID,
      orgId: owner.orgId,
      homeSpaceId: owner.defaultSpaceId,
      createdBy: owner.user.id,
      draftManifest: { name: AGENT_ID, version: "0.1.0", type: "agent", description: "Agent" },
    });
    endpoint = `/api/mcp/o/${owner.orgId}`;
  });

  it("answers an owner's minted token what REST answers, and refuses a member as REST does", async () => {
    expect(await restPatch(owner, { block_user_connections: true })).toBe(400);
    expect(await restPatch(member, { proxyId: "none" })).toBe(403);

    const ownerToken = await mintToken(owner);
    const memberToken = await mintToken(member);

    const read = await invoke(ownerToken, "getOrgPackageSettings");
    expect(read.status).toBe(200);
    expect(read.body.object).toBe("org_package_settings");

    const wrote = await invoke(ownerToken, "updateOrgPackageSettings", { proxyId: "none" });
    expect(wrote.status).toBe(200);
    expect(wrote.body.proxyId).toBe("none");

    // A field that does not apply is the handler's own 400, relayed unchanged.
    const refusedField = await invoke(ownerToken, "updateOrgPackageSettings", {
      block_user_connections: true,
    });
    expect(refusedField.status).toBe(400);

    for (const operation of ["getOrgPackageSettings", "updateOrgPackageSettings"] as const) {
      const refused = await invoke(memberToken, operation, { proxyId: null });
      expect(refused.status).toBe(403);
    }
  });

  it("gives the chat loopback bearer the same verdicts", async () => {
    const asOwner = await invoke(loopback(owner, "owner"), "updateOrgPackageSettings", {
      proxyId: "none",
    });
    expect(asOwner.status).toBe(200);

    const asMember = await invoke(loopback(member, "member"), "updateOrgPackageSettings", {
      proxyId: null,
    });
    expect(asMember.status).toBe(403);
    expect((await invoke(loopback(member, "member"), "getOrgPackageSettings")).status).toBe(403);
  });
});
