// SPDX-License-Identifier: Apache-2.0

/**
 * What the scopes of an access token bound to an MCP resource allow, over the real app and real
 * tokens (DCR client, authorization code, consent):
 *
 *   - `mcp:read` serves the connection and every tool that discovers or reads;
 *   - `mcp:invoke` adds the tools that act, within the user's own role;
 *   - a request the token is short of is an HTTP 403 `insufficient_scope` naming both scopes, as
 *     the 401 does, and no other 403 carries a challenge;
 *   - a session, an API key and the chat's bearer have no such scopes and are served as before.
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
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import { seedApiKey, seedSpaceMember } from "../../../../../test/helpers/seed.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import {
  inSpace,
  mcpHeaders,
  mcpModernRpc,
  mcpPath,
  mcpRpc,
  mintMcpInstanceToken,
  registerMcpClient,
  MCP_ACCEPT,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { getMcpSpaceResourceUri } from "../../../../lib/audiences.ts";
import { resetOidcGuardsLimiters } from "../../../oidc/auth/guards.ts";
import { TOOL_SPACE_RULES } from "../../call-space.ts";

const app = getTestApp();
await registerTestPlatformApp();
const rpc = mcpRpc(app);
const modern = mcpModernRpc(app);

const READ = "openid mcp:read";
const NEITHER = "openid";

const CREATE_SPACE = {
  name: "invoke_operation",
  arguments: { operation_id: "createSpace", body: { name: "From a tool" } },
};
const toolCall = (params: Record<string, unknown>, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params,
});

type Headers_ = Record<string, string>;
const bearer = (ctx: TestContext, token: string): Headers_ => ({
  Authorization: `Bearer ${token}`,
  "X-Org-Id": ctx.orgId,
});

/** A 2025-era POST of any body, a batch included. */
const post = (headers: Headers_, body: unknown) =>
  app.request(mcpPath(headers), {
    method: "POST",
    headers: { ...mcpHeaders(headers), "content-type": "application/json", Accept: MCP_ACCEPT },
    body: JSON.stringify(body),
  });

async function toolNames(headers: Headers_): Promise<string[]> {
  const { envelope } = await rpc(headers, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  return (envelope.result!.tools as Array<{ name: string }>).map((tool) => tool.name);
}

/** The refusal of a token short of a scope: its status, code, way out, and challenge for `path`. */
async function expectStepUp(res: Response, path: string) {
  expect(res.status).toBe(403);
  const { code, detail } = (await res.json()) as { code: string; detail: string };
  expect(code).toBe("insufficient_scope");
  expect(detail).toContain("with the scopes `mcp:read mcp:invoke`");
  expect(detail).toContain("remove this server from the client and add it back");
  const challenge = res.headers.get("WWW-Authenticate");
  expect(challenge).toStartWith("Bearer ");
  expect(challenge).toContain('error="insufficient_scope"');
  expect(challenge).toContain('scope="mcp:read mcp:invoke"');
  expect(challenge).toContain(
    `resource_metadata="${getEnv().APP_URL}/.well-known/oauth-protected-resource${path}"`,
  );
}

const served = (envelope: JsonRpcEnvelope) =>
  envelope.error === undefined && envelope.result?.isError !== true;

describe("scopes of an MCP access token", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    resetOidcGuardsLimiters();
    ctx = await createTestContext({ orgSlug: "mcpscopes" });
  });

  const spaceCount = async () =>
    (await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, ctx.orgId))).length;

  it("with mcp:read alone, declares and serves the tools that read, and none that acts", async () => {
    const { authorize } = await registerMcpClient(app, ctx);
    const full = bearer(ctx, String((await authorize()).token.access_token));
    const read = bearer(ctx, String((await authorize({ scope: READ })).token.access_token));

    const [all, readable] = [await toolNames(full), await toolNames(read)];
    // An owner's list holds acting tools, so the comparison is not empty.
    expect(all).toContain("start_run");
    expect(readable).toEqual(
      all.filter(
        (name) => TOOL_SPACE_RULES[name as keyof typeof TOOL_SPACE_RULES].scope === "mcp:read",
      ),
    );

    for (const params of [
      { name: "search", arguments: { query: "space" } },
      { name: "describe", arguments: { kind: "operation", id: "createSpace" } },
      { name: "get_me", arguments: {} },
      { name: "list_files", arguments: { space_id: ctx.defaultSpaceId } },
    ]) {
      const { status, envelope } = await rpc(read, toolCall(params));
      expect({ name: params.name, status, served: served(envelope) }).toEqual({
        name: params.name,
        status: 200,
        served: true,
      });
    }
  });

  it("with mcp:read alone, answers every acting tool 403 insufficient_scope, in both eras", async () => {
    const read = bearer(ctx, await mintMcpInstanceToken(app, ctx, { scope: READ }));
    const before = await spaceCount();
    const path = mcpPath(read);
    const acting = Object.entries(TOOL_SPACE_RULES).filter(([, r]) => r.scope === "mcp:invoke");
    expect(acting.length).toBeGreaterThan(0);
    for (const [name] of acting) {
      await expectStepUp(await post(read, toolCall({ name, arguments: {} })), path);
    }
    await expectStepUp(await post(read, toolCall(CREATE_SPACE)), path);
    await expectStepUp(
      await post(read, [toolCall({ name: "get_me", arguments: {} }), toolCall(CREATE_SPACE, 2)]),
      path,
    );
    const { response } = await modern(read, "tools/call", CREATE_SPACE);
    await expectStepUp(response, path);
    expect(await spaceCount()).toBe(before);
  });

  it("binds on a space's endpoint too, for a token of the space and one of the organization", async () => {
    const { authorize } = await registerMcpClient(app, ctx);
    const resource = getMcpSpaceResourceUri(ctx.orgId, ctx.defaultSpaceId);
    for (const request of [{ scope: READ }, { scope: READ, resource }]) {
      const { token } = await authorize(request);
      const pinned = inSpace(bearer(ctx, String(token.access_token)), ctx.defaultSpaceId);
      expect(await toolNames(pinned)).not.toContain("invoke_operation");
      await expectStepUp(await post(pinned, toolCall({ ...CREATE_SPACE })), mcpPath(pinned));
    }
  });

  it("without mcp:read, serves nothing and names both scopes, whatever the request", async () => {
    const { authorize } = await registerMcpClient(app, ctx);
    for (const scope of [NEITHER, "openid mcp:invoke"]) {
      const headers = bearer(ctx, String((await authorize({ scope })).token.access_token));
      for (const method of ["initialize", "tools/list"]) {
        await expectStepUp(
          await post(headers, { jsonrpc: "2.0", id: 1, method, params: {} }),
          mcpPath(headers),
        );
      }
      await expectStepUp(await post(headers, toolCall(CREATE_SPACE)), mcpPath(headers));
      const get = await app.request(mcpPath(headers), { headers: mcpHeaders(headers) });
      await expectStepUp(get, mcpPath(headers));
    }
  });

  it("takes a method that starts like a task's for the unknown method it is", async () => {
    const read = bearer(ctx, await mintMcpInstanceToken(app, ctx, { scope: READ }));
    for (const method of ["tasks/list", "tasks/result", "tasks/unknown"]) {
      const { response, envelope } = await modern(read, method, { taskId: "x" });
      expect(response.headers.get("WWW-Authenticate")).toBeNull();
      expect({ method, code: envelope.error?.code }).toEqual({ method, code: -32601 });
    }
  });

  it("says a connection is read-only because of its token, whatever the role", async () => {
    /** What the instructions and `get_me` say of it, on both endpoints. */
    const told = async (headers: Headers_) => {
      const said: boolean[] = [];
      for (const target of [headers, inSpace(headers, ctx.defaultSpaceId)]) {
        const { envelope: opened } = await rpc(target, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "t", version: "0" },
          },
        });
        const { envelope: me } = await rpc(target, toolCall({ name: "get_me", arguments: {} }));
        for (const result of [opened.result!.instructions, me.result!.structuredContent]) {
          expect(result).toBeDefined();
          said.push(JSON.stringify(result).includes("read-only because of its access token"));
        }
        const { read_only_reason: reason } = me.result!.structuredContent as Record<
          string,
          unknown
        >;
        expect(typeof reason === "string").toBe(said.at(-1)!);
      }
      return said;
    };
    const everywhere = [true, true, true, true];
    const nowhere = [false, false, false, false];

    const { authorize } = await registerMcpClient(app, ctx);
    const token = async (scope?: string) =>
      bearer(ctx, String((await authorize(scope ? { scope } : {})).token.access_token));
    expect(await told(await token(READ))).toEqual(everywhere);
    expect(await told(await token())).toEqual(nowhere);

    const viewer = await memberContext(ctx, "guest");
    await seedSpaceMember({
      spaceId: ctx.defaultSpaceId,
      userId: viewer.user.id,
      presetRole: "viewer",
    });
    const viewing = bearer(viewer, await mintMcpInstanceToken(app, viewer, { scope: READ }));
    expect(await told(viewing)).toEqual(everywhere);

    // No client authorizes a key again: its scopes are fixed when it is created.
    const { rawKey } = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["mcp:read"],
    });
    expect(await told(bearer(ctx, rawKey))).toEqual(nowhere);
    const chat = loopbackHeaders(ctx, ctx.orgId, { orgRole: "owner", permissions: ["mcp:read"] });
    expect(await told(chat)).toEqual(nowhere);
  });

  it("with mcp:invoke, leaves the user's own role to decide", async () => {
    const before = await spaceCount();
    const owner = bearer(ctx, await mintMcpInstanceToken(app, ctx));
    expect(served((await rpc(owner, toolCall(CREATE_SPACE))).envelope)).toBe(true);
    expect(await spaceCount()).toBe(before + 1);

    // A guest with a `viewer` row: the token names `mcp:invoke`, the role does not grant it. No
    // scope would, so the answer is the protocol's unknown tool, not a challenge.
    const viewer = await memberContext(ctx, "guest");
    await seedSpaceMember({
      spaceId: ctx.defaultSpaceId,
      userId: viewer.user.id,
      presetRole: "viewer",
    });
    const headers = bearer(ctx, await mintMcpInstanceToken(app, viewer));
    const refused = await rpc(headers, toolCall(CREATE_SPACE));
    expect(refused.status).toBe(200);
    expect(refused.envelope.error?.code).toBe(-32602);
  });

  it("lifts the refusal when the client asks for the scopes the challenge names", async () => {
    const { authorize } = await registerMcpClient(app, ctx);
    const read = bearer(ctx, String((await authorize({ scope: READ })).token.access_token));
    const refused = await post(read, toolCall(CREATE_SPACE));
    const scope = /scope="([^"]+)"/.exec(refused.headers.get("WWW-Authenticate")!)![1]!;

    const wider = await authorize({ scope: `openid ${scope}` });
    // The wider grant is the user's to give, not the first consent's.
    expect(wider.consentShown).toBe(true);
    const headers = bearer(ctx, String(wider.token.access_token));
    expect(served((await rpc(headers, toolCall(CREATE_SPACE))).envelope)).toBe(true);
  });

  it("gives a client that names no scope both of them, and a refresh what it asks for", async () => {
    const { clientId, authorize } = await registerMcpClient(app, ctx);
    const { token, claims } = await authorize({ scope: undefined });
    expect(String(claims.scope).split(" ")).toEqual(
      expect.arrayContaining(["mcp:read", "mcp:invoke"]),
    );
    expect(await toolNames(bearer(ctx, String(token.access_token)))).toContain("invoke_operation");

    const refresh = async (refreshToken: unknown, scope?: string) =>
      (await (
        await app.request("/api/auth/oauth2/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: String(refreshToken),
            client_id: clientId,
            resource: String(
              [claims.aud].flat().find((aud) => String(aud).includes("/api/mcp/o/")),
            ),
            ...(scope ? { scope } : {}),
          }),
        })
      ).json()) as Record<string, unknown>;
    const same = await refresh(token.refresh_token);
    expect(await toolNames(bearer(ctx, String(same.access_token)))).toContain("invoke_operation");
    const narrower = await refresh(same.refresh_token, READ);
    expect(await toolNames(bearer(ctx, String(narrower.access_token)))).not.toContain(
      "invoke_operation",
    );
  });

  it("sends no challenge with a 403 no scope would lift", async () => {
    // A guest holds no role in any space: the token is whole.
    const guest = await memberContext(ctx, "guest");
    const noRole = await post(bearer(ctx, await mintMcpInstanceToken(app, guest)), {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(noRole.status).toBe(403);
    expect(noRole.headers.get("WWW-Authenticate")).toBeNull();

    // Nor does one make its holder a member of the organization.
    const other = await createTestContext({ orgSlug: "mcpscopesother" });
    const wrongOrg = await post(
      { ...orgOnlyHeaders(other), "X-Org-Id": ctx.orgId },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
    );
    expect(wrongOrg.status).toBe(403);
    expect(wrongOrg.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("serves a session, an API key and the chat's bearer by their own rights", async () => {
    const key = async (scopes: string[]) => ({
      Authorization: `Bearer ${
        (
          await seedApiKey({
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            createdBy: ctx.user.id,
            scopes,
          })
        ).rawKey
      }`,
      "X-Org-Id": ctx.orgId,
    });
    const chat = (permissions: string[]) =>
      loopbackHeaders(ctx, ctx.orgId, { orgRole: "owner", permissions });
    const listSpaces = { name: "invoke_operation", arguments: { operation_id: "listSpaces" } };
    const whole = ["mcp:read", "mcp:invoke", "spaces:read"];
    for (const headers of [orgOnlyHeaders(ctx), await key(whole), chat(whole)]) {
      const { status, envelope } = await rpc(headers, toolCall(listSpaces));
      expect({ status, served: served(envelope) }).toEqual({ status: 200, served: true });
    }
    // Short of `mcp:invoke`, the tool is unknown to them: they have no scope to step up to.
    for (const headers of [await key(["mcp:read"]), chat(["mcp:read"])]) {
      const res = await post(headers, toolCall(listSpaces));
      expect(res.status).toBe(200);
      expect(((await res.json()) as JsonRpcEnvelope).error?.code).toBe(-32602);
      expect(res.headers.get("WWW-Authenticate")).toBeNull();
    }
  });
});
