// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's level of a package's settings is an operation like its space twins: the
 * session, a minted MCP instance token re-entering through `invoke_operation`'s in-process
 * dispatch and the chat's loopback bearer all reach it, under the same rule
 * (`org-agents:configure` for an agent's write). Only a credential acting org-wide writes it, the
 * level governing every space; one pinned to a space resets that space alone. The same rule
 * holds a package's offer to the organization.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { orgPackageSettings, packageDistTags, spacePackages } from "@appstrate/db/schema";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import { flushRedis } from "../../../../../test/helpers/redis.ts";
import { createTestContext, type TestContext } from "../../../../../test/helpers/auth.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import {
  seedAgent,
  seedPackageVersion,
  seedSpace,
  seedSpacePackage,
} from "../../../../../test/helpers/seed.ts";
import { internalDispatchHeader } from "../../../../lib/internal-dispatch.ts";
import { getMcpOrgResourceUri, getMcpSpaceResourceUri } from "../../../../lib/audiences.ts";
import { authorizationCodeFlow } from "../../../oidc/test/helpers/authorization-code-flow.ts";
import { overrideJwks } from "../../../oidc/services/enduser-token.ts";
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
  // `truncateAll` deleted the signing key the verifier cached, which it re-reads once per 30 s.
  overrideJwks(null);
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
    expect(operations.has("resetOrgPackageSpaceSettings")).toBe(true);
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

  describe("a credential confined to a space", () => {
    let other: string;
    const sizeIn = async (spaceId: string) => {
      const [row] = await db
        .select({ runSize: spacePackages.runSize })
        .from(spacePackages)
        .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, AGENT)));
      return row?.runSize ?? null;
    };
    const resetBody = (spaceId: string) => ({ setting: "run_size", space_ids: [spaceId] });

    beforeEach(async () => {
      other = (await seedSpace({ orgId: ctx.orgId, name: "Other" })).id;
      for (const spaceId of [ctx.defaultSpaceId, other]) {
        await seedSpacePackage(spaceId, AGENT, { runSize: "s" });
      }
    });

    it("resets its own space through a token pinned to it, and answers 404 for another", async () => {
      const token = await mintInstanceToken(
        ctx,
        getMcpSpaceResourceUri(ctx.orgId, ctx.defaultSpaceId),
      );
      const refused = await invokeOn(token, "resetOrgPackageSpaceSettings", resetBody(other));
      expect(refused.status, JSON.stringify(refused.body)).toBe(404);
      expect(await sizeIn(other)).toBe("s");
      const own = await invokeOn(
        token,
        "resetOrgPackageSpaceSettings",
        resetBody(ctx.defaultSpaceId),
      );
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      expect(await sizeIn(ctx.defaultSpaceId)).toBeNull();
    });

    // A bearer bound to a set of spaces acts in the one a request enters; an organization-level
    // route enters none, so it reaches no space to reset (`callerReachableSpaces`).
    it("resets no space through a conversation limited to one, its own included", async () => {
      const limited = loopbackHeaders(ctx, ctx.orgId, {
        orgRole: "owner",
        permissions: ["agents:read", "agents:configure"],
        spaceIds: [ctx.defaultSpaceId],
      });
      for (const spaceId of [ctx.defaultSpaceId, other]) {
        const res = await app.request(`/api/org-packages/${AGENT}/settings/reset`, {
          method: "POST",
          headers: {
            ...limited,
            "X-Space-Id": ctx.defaultSpaceId,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(resetBody(spaceId)),
        });
        expect(res.status).toBe(404);
        expect(await sizeIn(spaceId)).toBe("s");
      }
    });
  });

  it("refuses an owner's token a package's offer on the space-pinned endpoint", async () => {
    const { id: versionId } = await seedPackageVersion({ packageId: AGENT });
    await db.insert(packageDistTags).values({ packageId: AGENT, tag: "latest", versionId });
    const token = await mintInstanceToken(ctx);
    const offer = (endpoint?: string) =>
      invokeOn(
        token,
        "setPackageAccess",
        { all_personal_spaces: false, all_team_spaces: true, space_ids: [] },
        endpoint,
      );
    const pinned = await offer();
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(403);
    const orgWide = await offer(`/api/mcp/o/${ctx.orgId}`);
    expect(orgWide.status, JSON.stringify(orgWide.body)).toBe(200);
  });
});
