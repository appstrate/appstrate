// SPDX-License-Identifier: Apache-2.0

/**
 * The invitations waiting for an account carry the tokens that join an organization, and
 * answering one is a person's click on the dashboard: the listing, the accept by id and the decline
 * answer that session alone. Every other credential of the same person is refused — the chat's loopback
 * bearer, a third-party OAuth client's token, and the session or a minted MCP instance token
 * re-entering through `invoke_operation`'s in-process dispatch — and neither is in the MCP catalog.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as jose from "jose";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgInvitations, user } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import { seedInvitation } from "../../../../../test/helpers/seed.ts";
import { internalDispatchHeader } from "../../../../lib/internal-dispatch.ts";
import { getMcpOrgResourceUri } from "../../../../lib/audiences.ts";
import { overrideJwks } from "../../../oidc/services/enduser-token.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import { getCatalog } from "../../catalog.ts";
import mcpModule from "../../index.ts";

const app = getTestApp();
await registerTestPlatformApp();

const REDIRECT_URI = "http://localhost:9918/callback";
const { publicKey, privateKey } = await jose.generateKeyPair("ES256", { extractable: true });
const TEST_KID = "pending-invitations-doors-key";
const testJwk = { ...(await jose.exportJWK(publicKey)), kid: TEST_KID, alg: "ES256", use: "sig" };

/** A real MCP instance token for `ctx.user` (DCR client, authorization-code flow, MCP audience). */
async function mintInstanceToken(ctx: TestContext): Promise<string> {
  const registered = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP client (pending invitations doors)",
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

/** A third-party OAuth client's token (`actor_type: dashboard_user`), signed by a key the OIDC strategy is pointed at. */
async function mintThirdPartyToken(ctx: TestContext): Promise<string> {
  overrideJwks(async () => ({ keys: [testJwk] }));
  return new jose.SignJWT({
    actor_type: "dashboard_user",
    org_id: ctx.orgId,
    org_role: "owner",
    email: ctx.user.email,
    scope: "openid",
  })
    .setProtectedHeader({ alg: "ES256", kid: TEST_KID })
    .setIssuer(`${process.env.APP_URL!}/api/auth`)
    .setAudience(process.env.APP_URL!)
    .setIssuedAt()
    .setExpirationTime("2m")
    .setSubject(ctx.user.id)
    .sign(privateKey);
}

/** Each credential that is not the dashboard's session, as the headers it reaches the route with. */
const CREDENTIALS = {
  "the chat's loopback bearer": async (ctx: TestContext) =>
    loopbackHeaders(ctx, ctx.orgId, { orgRole: "owner", permissions: [] }),
  // `invoke_operation` re-enters in-process with the caller's credential and the dispatch marker.
  "the session re-entering through the MCP dispatch": async (ctx: TestContext) => {
    const [name, value] = internalDispatchHeader();
    return { Cookie: ctx.cookie, [name]: value };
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

describe("the pending invitations of an account, through every door", () => {
  let ctx: TestContext;
  let invitation: { id: string; token: string };

  afterEach(() => overrideJwks(null));

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    ctx = await createTestContext({ orgSlug: "acme" });
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, ctx.user.id));
    const inviting = await createTestContext({ orgSlug: "inviting" });
    invitation = await seedInvitation({ orgId: inviting.orgId, email: ctx.user.email });
  });

  const statusOfInvitation = async () =>
    (await db.select().from(orgInvitations).where(eq(orgInvitations.id, invitation.id)))[0]?.status;

  it.each(Object.keys(CREDENTIALS))(
    "refuses %s with dashboard_session_required",
    async (credential) => {
      const headers = await CREDENTIALS[credential as keyof typeof CREDENTIALS](ctx);
      const res = await app.request("/api/me/invitations", { headers });
      expect(res.status, await res.clone().text()).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("dashboard_session_required");
    },
  );

  it.each(Object.keys(CREDENTIALS))(
    "refuses a decline by %s with dashboard_session_required, the invitation still pending",
    async (credential) => {
      const headers = await CREDENTIALS[credential as keyof typeof CREDENTIALS](ctx);
      const res = await app.request(`/api/me/invitations/${invitation.id}/decline`, {
        method: "POST",
        headers,
      });
      expect(res.status, await res.clone().text()).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("dashboard_session_required");
      expect(await statusOfInvitation()).toBe("pending");
    },
  );

  it.each(Object.keys(CREDENTIALS))(
    "refuses an accept by %s with dashboard_session_required, the invitation still pending",
    async (credential) => {
      const headers = await CREDENTIALS[credential as keyof typeof CREDENTIALS](ctx);
      const res = await app.request(`/api/me/invitations/${invitation.id}/accept`, {
        method: "POST",
        headers,
      });
      expect(res.status, await res.clone().text()).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe("dashboard_session_required");
      expect(await statusOfInvitation()).toBe("pending");
    },
  );

  it("lets the dashboard's own session decline", async () => {
    const res = await app.request(`/api/me/invitations/${invitation.id}/decline`, {
      method: "POST",
      headers: { Cookie: ctx.cookie },
    });
    expect(res.status).toBe(204);
    expect(await statusOfInvitation()).toBe("declined");
  });

  it("answers the dashboard's own session with the invitation", async () => {
    const res = await app.request("/api/me/invitations", { headers: { Cookie: ctx.cookie } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1);
  });

  it("keeps the listing, the accept and the decline out of the MCP catalog, not the organizations of the account", () => {
    const operations = getCatalog().operations;
    expect(operations.has("listMyInvitations")).toBe(false);
    expect(operations.has("acceptMyInvitation")).toBe(false);
    expect(operations.has("declineMyInvitation")).toBe(false);
    expect(operations.has("listMyOrgs")).toBe(true);
  });
});
