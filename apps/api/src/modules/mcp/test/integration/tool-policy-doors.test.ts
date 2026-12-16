// SPDX-License-Identifier: Apache-2.0

/**
 * A tool policy, a space's blocks or the organization's approvals, rule and blocks, is a person's
 * decision on the dashboard: every other credential is refused on the writes of both levels — the
 * chat's loopback bearer, a third-party OAuth client's token, and the session or a minted MCP
 * instance token re-entering through `invoke_operation`'s in-process dispatch — and those writes
 * are not in the MCP catalog.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as jose from "jose";
import { db } from "@appstrate/db/client";
import { integrationToolApprovals, integrationToolBlocks } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import { seedProxyIntegration } from "../../../../../test/helpers/credential-proxy-fixtures.ts";
import { remoteIntegrationManifest } from "../../../../../test/helpers/integration-manifests.ts";
import { snapshotTools, tool, toolFingerprint } from "../../../../../test/helpers/tool-policy.ts";
import { internalDispatchHeader } from "../../../../lib/internal-dispatch.ts";
import { getMcpOrgResourceUri } from "../../../../lib/audiences.ts";
import { overrideJwks } from "../../../oidc/services/enduser-token.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import { getCatalog } from "../../catalog.ts";
import mcpModule from "../../index.ts";

const app = getTestApp();
await registerTestPlatformApp();

const ID = "@acme/files";
const WRITES = [
  "blockIntegrationTools",
  "unblockIntegrationTool",
  "approveOrgIntegrationTools",
  "revokeOrgIntegrationToolApproval",
  "revokeOrgIntegrationToolDefinitionApproval",
  "setOrgIntegrationToolAdmission",
  "blockOrgIntegrationTools",
  "unblockOrgIntegrationTool",
];

const REDIRECT_URI = "http://localhost:9917/callback";
const { publicKey, privateKey } = await jose.generateKeyPair("ES256", { extractable: true });
const TEST_KID = "tool-policy-doors-key";
const testJwk = { ...(await jose.exportJWK(publicKey)), kid: TEST_KID, alg: "ES256", use: "sig" };

/** A real MCP instance token for `ctx.user` (DCR client, authorization-code flow, MCP audience). */
async function mintInstanceToken(ctx: TestContext): Promise<string> {
  const registered = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP client (tool policy doors)",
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
    resource: getMcpOrgResourceUri(ctx.orgId),
  });
  return String(token.access_token);
}

/**
 * A third-party OAuth client's token (`actor_type: dashboard_user`, a delegate under its scope
 * ceiling), signed by a key the OIDC strategy is pointed at, holding both levels' permissions.
 */
async function mintThirdPartyToken(ctx: TestContext): Promise<string> {
  overrideJwks(async () => ({ keys: [testJwk] }));
  return new jose.SignJWT({
    actor_type: "dashboard_user",
    org_id: ctx.orgId,
    org_role: "owner",
    email: ctx.user.email,
    scope: "openid integrations:read integrations:configure org-integrations:configure",
  })
    .setProtectedHeader({ alg: "ES256", kid: TEST_KID })
    .setIssuer(`${process.env.APP_URL!}/api/auth`)
    .setAudience(process.env.APP_URL!)
    .setIssuedAt()
    .setExpirationTime("2m")
    .setSubject(ctx.user.id)
    .sign(privateKey);
}

/** Each credential that is not the dashboard's session, as the headers it reaches a route with. */
const CREDENTIALS = {
  "the chat's loopback bearer": async (ctx: TestContext) =>
    loopbackHeaders(ctx, ctx.orgId, {
      orgRole: "owner",
      permissions: ["integrations:read", "integrations:configure", "org-integrations:configure"],
      spaceIds: [ctx.defaultSpaceId],
    }),
  // `invoke_operation` re-enters in-process with the caller's credential and the dispatch marker.
  "the session re-entering through the MCP dispatch": async (ctx: TestContext) => {
    const [name, value] = internalDispatchHeader();
    return { Cookie: ctx.cookie, "X-Org-Id": ctx.orgId, [name]: value };
  },
  "an MCP instance token re-entering through the MCP dispatch": async (ctx: TestContext) => {
    const [name, value] = internalDispatchHeader();
    return {
      Authorization: `Bearer ${await mintInstanceToken(ctx)}`,
      "X-Org-Id": ctx.orgId,
      [name]: value,
    };
  },
  "a third-party OAuth client's token": async (ctx: TestContext) => ({
    Authorization: `Bearer ${await mintThirdPartyToken(ctx)}`,
    "X-Org-Id": ctx.orgId,
  }),
};

describe("the tool policy writes, through every door", () => {
  let ctx: TestContext;

  const blockInSpace = (headers: Record<string, string>) =>
    app.request(`/api/integrations/${ID}/tool-policy/blocks`, {
      method: "POST",
      headers: { ...headers, "X-Space-Id": ctx.defaultSpaceId, "Content-Type": "application/json" },
      body: JSON.stringify({ tools: ["write_file"] }),
    });

  const approveForOrg = (headers: Record<string, string>) =>
    app.request(`/api/org-integrations/${ID}/tool-policy/approvals`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        tools: [{ name: "write_file", fingerprint: toolFingerprint("write_file") }],
      }),
    });

  const nothingWritten = async () => {
    expect(await db.select().from(integrationToolApprovals)).toHaveLength(0);
    expect(await db.select().from(integrationToolBlocks)).toHaveLength(0);
  };

  afterEach(() => overrideJwks(null));

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "acme" });
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
    await seedProxyIntegration(
      ctx,
      remoteIntegrationManifest({
        name: ID,
        displayName: "Files",
        tools_policy: { read_file: {} },
      }),
    );
    await snapshotTools({ orgId: ctx.orgId, packageId: ID }, [tool("write_file")]);
  });

  const cases = Object.keys(CREDENTIALS).flatMap((credential) =>
    (["space", "organization"] as const).map((level) => [credential, level] as const),
  );
  it.each(cases)(
    "refuses %s on a %s write with dashboard_session_required, writing nothing",
    async (credential, level) => {
      const headers = await CREDENTIALS[credential as keyof typeof CREDENTIALS](ctx);
      const res = await (level === "space" ? blockInSpace(headers) : approveForOrg(headers));
      expect(res.status, await res.clone().text()).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("dashboard_session_required");
      await nothingWritten();
    },
  );

  it("keeps the writes of both levels out of the MCP catalog, not their reads", () => {
    const operations = getCatalog().operations;
    for (const id of WRITES)
      expect({ id, listed: operations.has(id) }).toEqual({ id, listed: false });
    expect(operations.has("getIntegrationToolPolicy")).toBe(true);
    expect(operations.has("getOrgIntegrationToolPolicy")).toBe(true);
  });
});
