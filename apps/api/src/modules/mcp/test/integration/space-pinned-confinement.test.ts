// SPDX-License-Identifier: Apache-2.0

/**
 * What a connection confined to one space answers about the rest of the organization, end to end
 * over real tokens: a space-bound token on the space-pinned endpoint names nothing beside its space.
 *
 *   - `get_me` and `listMyConnections` list only the integrations the space runs: a connection of
 *     an integration switched on in another space is no part of it, whatever the connection reaches;
 *   - the org-wide endpoint keeps telling its caller what it holds but cannot use (`active: false`);
 *   - an MCP token, bound to one organization by its audience, lists that organization alone, where
 *     the person's own session lists every organization they belong to;
 *   - the space URL confines whatever reaches it, an organization-bound token or a session, as it
 *     confines a token minted for the space.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { eq, like } from "drizzle-orm";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { integrationConnections, oauthResource } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { db, truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import {
  createTestContext,
  createTestOrg,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  seedPackage,
  seedPublishedVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../../../../test/helpers/seed.ts";
import { seedProxyIntegration } from "../../../../../test/helpers/credential-proxy-fixtures.ts";
import {
  httpHeaderDelivery,
  localIntegrationManifest,
} from "../../../../../test/helpers/integration-manifests.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { overrideJwks } from "../../../oidc/services/enduser-token.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { getMcpOrgResourceUri, getMcpSpaceResourceUri } from "../../../../lib/audiences.ts";
import { resetOidcGuardsLimiters } from "../../../oidc/auth/guards.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import mcpModule from "../../index.ts";

const app = getTestApp();
await registerTestPlatformApp();
const REDIRECT_URI = "http://localhost:9918/callback";

/** Switched on in the default space only. */
const ELSEWHERE = "@confine/elsewhere";
/** Switched on in the team space the endpoint pins. */
const HERE = "@confine/here";

const orgPath = (org: string) => `/api/mcp/o/${org}`;
const spacePath = (org: string, space: string) => `${orgPath(org)}/s/${space}`;

function integration(name: string): IntegrationManifest {
  return {
    ...localIntegrationManifest({
      name,
      displayName: name,
      description: `confinement ${name}`,
      auths: {
        api: {
          type: "api_key",
          authorizedUris: ["https://1.1.1.1/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "api_key",
          }),
        },
      },
    }),
    _meta: { "dev.appstrate/api": { auths: { api: {} } } },
  } as IntegrationManifest;
}

async function mint(ctx: TestContext, resource: string): Promise<string> {
  const reg = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP client (space confinement)",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const { token } = await authorizationCodeFlow(app, {
    cookie: ctx.cookie,
    clientId: client_id,
    redirectUri: REDIRECT_URI,
    scope: "openid mcp:read mcp:invoke",
    resource,
  });
  return String(token.access_token);
}

/** A bearer token, or the headers of another credential (a session). */
type Credential = string | Record<string, string>;

async function callTool(
  path: string,
  credential: Credential,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const res = await app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: MCP_ACCEPT,
      ...(typeof credential === "string" ? { Authorization: `Bearer ${credential}` } : credential),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const envelope = (await res.json()) as JsonRpcEnvelope;
  const content = (envelope.result?.content as Array<{ text: string }>) ?? [];
  return {
    isError: envelope.result?.isError === true,
    payload: content[0] ? (JSON.parse(content[0].text) as Record<string, unknown>) : {},
  };
}

/** The 200 body of an operation dispatched through `invoke_operation`. */
async function invoke(
  path: string,
  bearer: Credential,
  operationId: string,
  args: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { payload } = await callTool(path, bearer, "invoke_operation", {
    operation_id: operationId,
    ...args,
  });
  return {
    status: payload.status as number,
    body: (payload.body ?? payload) as Record<string, unknown>,
  };
}

/** The organization ids an operation listing organizations answers. */
async function listedOrgs(
  path: string,
  bearer: Credential,
  operationId: string,
): Promise<string[]> {
  const { status, body } = await invoke(path, bearer, operationId);
  expect(status).toBe(200);
  return ((body.data ?? []) as Array<{ id: string }>).map((org) => org.id);
}

/** The integration ids `get_me` lists under `connections`. */
async function getMeIntegrations(
  path: string,
  bearer: Credential,
  args: Record<string, unknown> = {},
): Promise<Array<{ id: string; active: boolean }>> {
  const { isError, payload } = await callTool(path, bearer, "get_me", args);
  expect(isError).toBe(false);
  const body = (payload.body ?? payload) as {
    connections?: Array<{ integration_package_id: string; active: boolean }>;
  };
  return (body.connections ?? []).map((c) => ({ id: c.integration_package_id, active: c.active }));
}

/** The integration ids `listMyConnections` groups the caller's connections under. */
async function myConnectionIntegrations(path: string, bearer: Credential): Promise<string[]> {
  const { status, body } = await invoke(path, bearer, "listMyConnections");
  expect(status).toBe(200);
  return ((body.data ?? []) as Array<{ source_id: string }>).map((g) => g.source_id).sort();
}

describe("a connection confined to one space names nothing beside it", () => {
  let ctx: TestContext;
  let team: string;

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
    overrideJwks(null);
    ctx = await createTestContext();
    await mcpModule.events!.onOrgCreate!(ctx.orgId, ctx.user.email);
    team = (await seedSpace({ orgId: ctx.orgId, name: "Team", visibility: "closed" })).id;
    await seedSpaceMember({ spaceId: team, userId: ctx.user.id, presetRole: "admin" });

    // ELSEWHERE runs in the default space only, HERE in the team space only; the user holds an
    // organization-scoped connection to each, which reaches every space.
    await seedProxyIntegration(ctx, integration(ELSEWHERE));
    await seedPackage({
      id: HERE,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: integration(HERE),
    });
    await seedPublishedVersion(HERE, "1.0.0");
    await seedSpacePackage(team, HERE);
    for (const integrationId of [ELSEWHERE, HERE]) {
      await db.insert(integrationConnections).values({
        integrationId,
        authKey: "api",
        accountId: `acct-${integrationId}`,
        label: `acct-${integrationId}`,
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
        scopesGranted: [],
      });
    }
  });

  afterEach(async () => {
    await db
      .delete(oauthResource)
      .where(like(oauthResource.identifier, `${getMcpOrgResourceUri(ctx.orgId)}%`));
  });

  describe("get_me and listMyConnections", () => {
    it("a space-bound token lists only the integrations its space runs", async () => {
      const bearer = await mint(ctx, getMcpSpaceResourceUri(ctx.orgId, team));
      const path = spacePath(ctx.orgId, team);

      expect(await getMeIntegrations(path, bearer)).toEqual([{ id: HERE, active: true }]);
      expect(await myConnectionIntegrations(path, bearer)).toEqual([HERE]);
    });

    it("reaches that connection through no other door, and keeps a row of its own space", async () => {
      const bearer = await mint(ctx, getMcpSpaceResourceUri(ctx.orgId, team));
      const path = spacePath(ctx.orgId, team);
      const [orgRow] = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(eq(integrationConnections.integrationId, ELSEWHERE));

      const listed = await invoke(path, bearer, "listIntegrationConnections", {
        path_params: { packageId: ELSEWHERE },
      });
      expect(listed.status).toBe(200);
      expect(listed.body.data).toEqual([]);
      const renamed = await invoke(path, bearer, "updateMyConnection", {
        path_params: { connectionId: orgRow!.id },
        body: { label: "x" },
      });
      expect(renamed.status).toBe(404);

      // A row scoped to the space is the space's own, whether the integration runs there or not.
      await db.insert(integrationConnections).values({
        integrationId: ELSEWHERE,
        authKey: "api",
        accountId: "acct-team",
        label: "acct-team",
        orgId: ctx.orgId,
        spaceId: team,
        userId: ctx.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
        scopesGranted: [],
      });
      expect(await myConnectionIntegrations(path, bearer)).toEqual([ELSEWHERE, HERE].toSorted());
    });

    it("the org-wide endpoint still names what the caller holds but the space does not run", async () => {
      const bearer = await mint(ctx, getMcpOrgResourceUri(ctx.orgId));
      const listed = await getMeIntegrations(orgPath(ctx.orgId), bearer, { space_id: team });
      expect(listed).toContainEqual({ id: HERE, active: true });
      expect(listed).toContainEqual({ id: ELSEWHERE, active: false });
    });
  });

  describe("the organizations listed", () => {
    let otherOrgId: string;

    beforeEach(async () => {
      otherOrgId = (await createTestOrg(ctx.user.id, { slug: "second-org" })).org.id;
    });

    it("an MCP token lists the organization it is bound to, and no other", async () => {
      const onSpace = await mint(ctx, getMcpSpaceResourceUri(ctx.orgId, team));
      const onOrg = await mint(ctx, getMcpOrgResourceUri(ctx.orgId));
      for (const operationId of ["listMyOrgs", "listOrganizations"]) {
        expect(await listedOrgs(spacePath(ctx.orgId, team), onSpace, operationId)).toEqual([
          ctx.orgId,
        ]);
        expect(await listedOrgs(orgPath(ctx.orgId), onOrg, operationId)).toEqual([ctx.orgId]);
      }
    });

    it("the person's own session lists every organization they belong to", async () => {
      for (const path of ["/api/me/orgs", "/api/orgs"]) {
        const res = await app.request(path, { headers: { Cookie: ctx.cookie } });
        expect(res.status).toBe(200);
        const ids = ((await res.json()) as { data: Array<{ id: string }> }).data.map((o) => o.id);
        expect(ids.sort()).toEqual([ctx.orgId, otherOrgId].sort());
      }
    });
  });

  describe("the space URL confines whatever reaches it", () => {
    let otherOrgId: string;

    beforeEach(async () => {
      otherOrgId = (await createTestOrg(ctx.user.id, { slug: "third-org" })).org.id;
    });

    async function expectConfinedToTeam(credential: Credential) {
      const path = spacePath(ctx.orgId, team);
      const spaces = await invoke(path, credential, "listSpaces");
      expect(spaces.status).toBe(200);
      expect(((spaces.body.data ?? []) as Array<{ id: string }>).map((s) => s.id)).toEqual([team]);
      expect(
        (await invoke(path, credential, "getSpace", { path_params: { id: ctx.defaultSpaceId } }))
          .status,
      ).toBe(403);
      expect(await getMeIntegrations(path, credential)).toEqual([{ id: HERE, active: true }]);
      expect(await myConnectionIntegrations(path, credential)).toEqual([HERE]);
      expect(await listedOrgs(path, credential, "listMyOrgs")).toEqual([ctx.orgId]);
      expect(otherOrgId).not.toBe(ctx.orgId);
      const rename = await callTool(path, credential, "invoke_operation", {
        operation_id: "updateOrganization",
        path_params: { orgId: ctx.orgId },
        body: { name: "Renamed from a space URL" },
      });
      expect(rename.isError).toBe(true);
      expect(rename.payload).toMatchObject({ code: "not_granted", status: 403 });
    }

    it("an organization-bound token", async () => {
      await expectConfinedToTeam(await mint(ctx, getMcpOrgResourceUri(ctx.orgId)));
    });

    it("a session", async () => {
      await expectConfinedToTeam({ Cookie: ctx.cookie, "X-Org-Id": ctx.orgId });
    });

    it("while the same session keeps the organization on the org-wide endpoint", async () => {
      const session = { Cookie: ctx.cookie, "X-Org-Id": ctx.orgId };
      const spaces = await invoke(orgPath(ctx.orgId), session, "listSpaces", { space_id: team });
      expect(((spaces.body.data ?? []) as Array<{ id: string }>).map((s) => s.id)).toContain(
        ctx.defaultSpaceId,
      );
    });
  });
});
