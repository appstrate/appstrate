// SPDX-License-Identifier: Apache-2.0

/**
 * An unpinned connection reaches every space where the caller holds a role
 * (`docs/plans/mcp-org-wide-spaces.md`). The caller here is `operator` in the
 * default space, `admin` in "Gestion" and `viewer` in "Lecture": three roles,
 * so an operation allowed in one space is refused in another.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { and, eq } from "drizzle-orm";
import { getEnv } from "@appstrate/env";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import {
  auditEvents,
  integrationConnections,
  organizations,
  packages,
  runs,
  spaceMembers,
} from "@appstrate/db/schema";
import * as spacesService from "../../../../services/space-lookup.ts";
import { db } from "../../../../../test/helpers/db.ts";
import { getTestApp } from "../../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../../test/helpers/db.ts";
import {
  createTestContext,
  memberContext,
  type TestContext,
} from "../../../../../test/helpers/auth.ts";
import {
  seedApiKey,
  seedPackage,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
  seedSpaceRole,
} from "../../../../../test/helpers/seed.ts";
import { localIntegrationManifest } from "../../../../../test/helpers/integration-manifests.ts";
import { readConnectToken } from "../../../../services/connect/connect-session.ts";
import { loopbackHeaders } from "../../../../../test/helpers/loopback.ts";
import {
  MCP_ACCEPT,
  mcpRpc,
  mintMcpInstanceToken,
  type JsonRpcEnvelope,
} from "../../../../../test/helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../../../test/helpers/platform-app.ts";
import { drainAudits } from "../../../../services/audit.ts";
import { OPERATION_SPACES_META_KEY } from "@appstrate/core/mcp-spaces";

const app = getTestApp();
await registerTestPlatformApp();
const rpc = mcpRpc(app);
const APP_BASE = getEnv().APP_URL.replace(/\/+$/, "");

function payload(envelope: JsonRpcEnvelope): { isError: boolean; data: Record<string, unknown> } {
  const content = (envelope.result?.content as Array<{ text: string }>) ?? [];
  return {
    isError: Boolean(envelope.result?.isError),
    data: content[0] ? (JSON.parse(content[0].text) as Record<string, unknown>) : {},
  };
}

describe("mcp org-wide connection", () => {
  let headers: Record<string, string>;
  let defaultSpaceId: string;
  let gestion: { id: string };
  let lecture: { id: string };
  let foreign: { id: string };
  let callerId: string;
  let caller: TestContext;
  let orgSlug: string;
  let orgName: string;

  beforeEach(async () => {
    await truncateAll();
    const owner = await createTestContext();
    caller = await memberContext(owner, "member", "operator");
    callerId = caller.user.id;
    orgSlug = owner.org.slug;
    orgName = owner.org.name;
    defaultSpaceId = owner.defaultSpaceId;
    gestion = await seedSpace({ orgId: owner.orgId, name: "Gestion", visibility: "closed" });
    lecture = await seedSpace({ orgId: owner.orgId, name: "Lecture", visibility: "closed" });
    foreign = await seedSpace({ orgId: owner.orgId, name: "Foreign", visibility: "closed" });
    await seedSpaceMember({ spaceId: gestion.id, userId: caller.user.id, presetRole: "admin" });
    await seedSpaceMember({ spaceId: lecture.id, userId: caller.user.id, presetRole: "viewer" });
    headers = { Cookie: caller.cookie, "X-Org-Id": owner.orgId };
  });

  let nextId = 1;
  const call = async (name: string, args: Record<string, unknown>, h = headers) => {
    const { envelope } = await rpc(h, {
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return envelope;
  };

  it("lists the reachable spaces in get_me, the rules in the instructions", async () => {
    const me = payload(await call("get_me", { space_id: gestion.id }));
    const spaces = me.data.spaces as Array<{ id: string; role: string }>;
    const byId = new Map(spaces.map((s) => [s.id, s]));
    expect(byId.get(defaultSpaceId)?.role).toBe("operator");
    expect(byId.get(gestion.id)?.role).toBe("admin");
    expect(byId.get(lecture.id)?.role).toBe("viewer");
    expect(byId.has(foreign.id)).toBe(false);
    // A caller without a personal space sees none marked so.
    expect(spaces.every((s) => (s as { personal?: boolean }).personal === false)).toBe(true);

    const { envelope } = await rpc(headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    const instructions = envelope.result?.instructions as string;
    expect(instructions).toContain(NO_FALLBACK_FRAGMENT);
    // A space that cannot serve is never swapped silently: the cases and their remedies.
    expect(instructions).toContain(
      "STOP: make no further call that changes anything or acts elsewhere",
    );
    expect(instructions).toContain("(c) Your role there does not allow the act");
    expect(instructions).toContain("use a space where it is active");
    expect(instructions).toContain("a `required: true` one will refuse its launch there");
    // Roles differ: an operation granted in some spaces only names them, under its own tag.
    expect(instructions).toContain(`createAgent [${gestion.id}]`);
    // The spaces are listed by the `space_id` schema, not repeated here.
    expect(instructions).toContain("Space names are not unique");
    expect(instructions).not.toContain(`Gestion (\`${gestion.id}\``);
  });

  it("answers get_me without a space: identity, org role and the spaces reached", async () => {
    const me = payload(await call("get_me", {}));
    expect(me.isError).toBe(false);
    expect(me.data.status).toBe(200);
    const body = me.data.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["org", "user"]);
    expect(body.user).toMatchObject({ id: callerId });
    // An org-pinned bearer resolves inline, past org context: its org still has a name.
    expect(body.org).toMatchObject({ role: "member", name: orgName, slug: orgSlug });
    const spaces = me.data.spaces as Array<{ id: string }>;
    expect(spaces.map((s) => s.id).sort()).toEqual([defaultSpaceId, gestion.id, lecture.id].sort());

    // A named space still answers with its lists.
    const inGestion = payload(await call("get_me", { space_id: gestion.id }));
    const scoped = inGestion.data.body as { space: { id: string }; connections: unknown };
    expect(scoped.space.id).toBe(gestion.id);
    expect(Array.isArray(scoped.connections)).toBe(true);
  });

  it("validates a package file in the personal space by default, as import does", async () => {
    await seedSpace({
      orgId: headers["X-Org-Id"]!,
      name: "Perso",
      ownerUserId: callerId,
      visibility: "private",
    });
    const validated = payload(
      await call("validate_package_file", { file_uri: "appfile://file_missing00" }),
    );
    expect(validated.isError).toBe(true);
    // Past the destination: the file itself is what is missing.
    expect(validated.data.code).toBe("not_found");
  });

  it("marks the caller's own personal space, where a new package goes by default", async () => {
    const perso = await seedSpace({
      orgId: headers["X-Org-Id"]!,
      name: "Perso",
      ownerUserId: callerId,
      visibility: "private",
    });

    const me = payload(await call("get_me", { space_id: gestion.id }));
    const spaces = me.data.spaces as Array<{ id: string; personal: boolean }>;
    const personal = new Map(spaces.map((s) => [s.id, s.personal]));
    expect(personal.get(perso.id)).toBe(true);
    expect(personal.get(defaultSpaceId)).toBe(false);
    expect(personal.get(gestion.id)).toBe(false);
    expect(personal.get(lecture.id)).toBe(false);

    const listed = await rpc(headers, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const spaceId = (
      listed.envelope.result?.tools as Array<{
        name: string;
        inputSchema: { properties: Record<string, { description: string }> };
      }>
    ).find((t) => t.name === "invoke_operation")!.inputSchema.properties.space_id!;
    expect(spaceId.description).toContain(
      "Perso (`" + perso.id + "`, role admin, your personal space)",
    );
    expect(spaceId.description).toContain("Gestion (`" + gestion.id + "`, role admin)");
    expect(spaceId.description.match(/your personal space\)/g)).toHaveLength(1);

    const { envelope } = await rpc(headers, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    });
    const instructions = envelope.result?.instructions as string;
    expect(instructions).toContain("your personal space (the one marked `your personal space`)");
    expect(instructions).toContain(
      "for a new connection (`initiateIntegrationConnect` without `connection_id`) and for `getIntegration`, omit it too: the server uses your personal space",
    );
    expect(instructions).toContain("personal_space_takes_no_keys");
    // A team space already chosen (named, or designated by the context) is used; team spaces
    // are offered only when there is none.
    expect(instructions).toContain(
      "the team space the request names, else the one your context designates",
    );
    expect(instructions).toContain("with none, offer the team spaces");
    expect(instructions).toContain("space-level OIDC client");
    expect(instructions).not.toContain(`Perso (\`${perso.id}\``);
  });

  it("creates a package in the personal space by default and respects an explicitly named team", async () => {
    const personal = await seedSpace({
      orgId: headers["X-Org-Id"]!,
      name: "Personnel",
      ownerUserId: callerId,
      visibility: "private",
    });
    for (const [name, requested, expected] of [
      ["personal-agent", undefined, personal.id],
      ["team-agent", gestion.id, gestion.id],
    ] as const) {
      const id = `@${orgSlug}/${name}`;
      const result = await call("invoke_operation", {
        operation_id: "createAgent",
        ...(requested && { space_id: requested }),
        body: {
          manifest: {
            name: id,
            type: "agent",
            version: "0.1.0",
            schema_version: "0.1",
            display_name: name,
            description: "Test agent",
          },
          content: "Summarize the request.",
        },
      });
      expect(payload(result).data).toMatchObject({ status: 201, space: { id: expected } });
      const [stored] = await db
        .select({ home: packages.homeSpaceId })
        .from(packages)
        .where(eq(packages.id, id));
      expect(stored?.home).toBe(expected);
    }
  });

  it("uses the remote run's body destination and fills it for a personal inline run", async () => {
    const operation_id = "createRemoteRun";
    // The launch states the runner's event protocol, as the CLI does (`runner_protocol_mismatch`).
    const protocol = { [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION };
    const source = {
      kind: "inline",
      manifest: {
        name: `@${orgSlug}/inline`,
        type: "agent",
        version: "0.1.0",
        schema_version: "0.1",
        display_name: "Inline",
        description: "Remote inline test",
      },
      prompt: "Summarize the request.",
    };
    const missing = await call("invoke_operation", {
      operation_id,
      headers: protocol,
      body: { source },
    });
    expect(payload(missing).data.accepted).toEqual([gestion.id]);

    const personal = await seedSpace({
      orgId: headers["X-Org-Id"]!,
      name: "Personnel",
      ownerUserId: callerId,
      visibility: "private",
    });
    for (const [body, expectedId] of [
      [{ source }, personal.id],
      [{ source, spaceId: gestion.id }, gestion.id],
    ] as const) {
      const result = payload(
        await call("invoke_operation", { operation_id, headers: protocol, body }),
      );
      expect(result.data.status).toBe(201);
      expect(result.data.space).toMatchObject({ id: expectedId });
      const [created] = await db
        .select({ spaceId: runs.spaceId })
        .from(runs)
        .where(eq(runs.id, (result.data.body as { id: string }).id));
      expect(created?.spaceId).toBe(expectedId);
    }

    const registry = await call("invoke_operation", {
      operation_id,
      headers: protocol,
      body: { source: { kind: "registry", packageId: `@${orgSlug}/existing` } },
    });
    expect(payload(registry).data.code).toBe("missing_argument");

    const unstated = payload(
      await call("invoke_operation", { operation_id, body: { source, spaceId: gestion.id } }),
    );
    expect(unstated.data.status).toBe(400);
    expect(unstated.data.body).toMatchObject({ code: "runner_protocol_mismatch" });
  });

  /** The caller's personal space, and an api_key integration homed and active there. */
  async function personalIntegration() {
    const orgId = headers["X-Org-Id"]!;
    const personal = await seedSpace({
      orgId,
      name: "Personnel",
      ownerUserId: callerId,
      visibility: "private",
    });
    const packageId = `@${orgSlug}/mail`;
    await seedPackage({
      id: packageId,
      orgId,
      type: "integration",
      homeSpaceId: personal.id,
      draftManifest: localIntegrationManifest({
        name: packageId,
        auths: { api: { type: "api_key" } },
      }),
    });
    await seedSpacePackage(personal.id, packageId);
    return { personal, packageId };
  }

  /**
   * With no space designated, `h` reads `packageId` and opens a new connection to it from
   * `personalId`: the connect token names that space and the imported row records it.
   */
  async function connectsFromPersonal(
    h: Record<string, string>,
    packageId: string,
    personalId: string,
  ) {
    const detail = payload(
      await call(
        "invoke_operation",
        { operation_id: "getIntegration", path_params: { packageId } },
        h,
      ),
    );
    expect(detail.data).toMatchObject({ status: 200, space: { id: personalId } });
    expect((detail.data.body as { auths: { auth_key: string }[] }).auths).toEqual([
      expect.objectContaining({ auth_key: "api" }),
    ]);

    const path_params = { packageId, authKey: "api" };
    const session = payload(
      await call(
        "invoke_operation",
        { operation_id: "initiateIntegrationConnect", path_params },
        h,
      ),
    );
    expect(session.data).toMatchObject({ status: 200, space: { id: personalId } });
    const connectUrl = new URL((session.data.body as { connect_url: string }).connect_url);
    expect(readConnectToken(connectUrl.searchParams.get("token")!)?.space_id).toBe(personalId);

    const imported = payload(
      await call(
        "invoke_operation",
        {
          operation_id: "importIntegrationConnection",
          path_params,
          body: { credentials: { api_key: "secret" } },
        },
        h,
      ),
    );
    expect(imported.data).toMatchObject({ status: 200, space: { id: personalId } });
    const rows = await db
      .select({ originSpaceId: integrationConnections.originSpaceId })
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, packageId));
    expect(rows.map((row) => row.originSpaceId)).toEqual([personalId]);
  }

  /** The chat's loopback bearer for the caller over their spaces, opened in `originSpaceId`. */
  const chatHeaders = (spaceIds: string[], originSpaceId?: string) =>
    loopbackHeaders(caller, caller.orgId, {
      orgRole: "member",
      permissions: [
        "mcp:read",
        "mcp:invoke",
        "chat:write",
        "agents:read",
        "agents:write",
        "integrations:read",
        "integrations:connect",
      ],
      spaceIds,
      restricted: false,
      originSpaceId,
    });

  it("reads the integration and opens a new connection from the personal space when no space is designated; a reconnect still asks", async () => {
    const { personal, packageId } = await personalIntegration();
    // The one integration is read from the personal space; the list still asks.
    const listed = payload(await call("invoke_operation", { operation_id: "listIntegrations" }));
    expect(listed.data.code).toBe("missing_argument");

    await connectsFromPersonal(headers, packageId, personal.id);

    // A reconnect addresses an existing row: its space stays the user's choice.
    const path_params = { packageId, authKey: "api" };
    for (const [operation_id, fields] of [
      ["initiateIntegrationConnect", {}],
      ["initiateIntegrationOAuth", {}],
      ["importIntegrationConnection", { credentials: { api_key: "secret" } }],
    ] as const) {
      const reconnect = payload(
        await call("invoke_operation", {
          operation_id,
          path_params,
          body: { ...fields, connection_id: crypto.randomUUID() },
        }),
      );
      expect(reconnect.isError).toBe(true);
      expect(reconnect.data.code).toBe("missing_argument");
      expect(reconnect.data.accepted).toContain(personal.id);
      expect(reconnect.data.accepted).toContain(gestion.id);
    }
  });

  it("opens a new connection from the personal space for a chat opened from « Tous les espaces »", async () => {
    const { personal, packageId } = await personalIntegration();
    await connectsFromPersonal(
      chatHeaders([personal.id, defaultSpaceId, gestion.id, lecture.id]),
      packageId,
      personal.id,
    );
  });

  it("opens a new connection from the personal space for an MCP client's instance token", async () => {
    const { personal, packageId } = await personalIntegration();
    const token = await mintMcpInstanceToken(app, caller);
    await connectsFromPersonal(
      { Authorization: `Bearer ${token}`, "X-Org-Id": caller.orgId },
      packageId,
      personal.id,
    );
  });

  it("reports the personal space's refusal of a new connection, trying no other space", async () => {
    const { personal, packageId } = await personalIntegration();
    // The org's personal-space role reads integrations and connects none; the caller's team
    // spaces connect, so a fallback to one of them would succeed.
    const role = await seedSpaceRole({
      orgId: caller.orgId,
      permissions: ["mcp:read", "mcp:invoke", "integrations:read"],
    });
    await db
      .update(organizations)
      .set({ personalSpacePresetRole: null, personalSpaceRoleId: role.id })
      .where(eq(organizations.id, caller.orgId));

    const detail = payload(
      await call("invoke_operation", {
        operation_id: "getIntegration",
        path_params: { packageId },
      }),
    );
    expect(detail.data).toMatchObject({ status: 200, space: { id: personal.id } });

    const refused = payload(
      await call("invoke_operation", {
        operation_id: "initiateIntegrationConnect",
        path_params: { packageId, authKey: "api" },
      }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatchObject({ status: 403, code: "not_granted" });
    expect(refused.data.error as string).toContain("Personnel");
    expect(refused.data.granted_in as string[]).toContain(gestion.id);
    expect(refused.data.granted_in as string[]).not.toContain(personal.id);
    const rows = await db
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, packageId));
    expect(rows).toEqual([]);
  });

  it("keeps a new connection in the space the chat was opened in, a new package going personal", async () => {
    const { personal, packageId } = await personalIntegration();
    await seedSpacePackage(gestion.id, packageId);
    const chat = chatHeaders([personal.id, defaultSpaceId, gestion.id, lecture.id], gestion.id);

    const detail = payload(
      await call(
        "invoke_operation",
        { operation_id: "getIntegration", path_params: { packageId } },
        chat,
      ),
    );
    expect(detail.data).toMatchObject({ status: 200, space: { id: gestion.id } });
    const session = payload(
      await call(
        "invoke_operation",
        {
          operation_id: "initiateIntegrationConnect",
          path_params: { packageId, authKey: "api" },
        },
        chat,
      ),
    );
    expect(session.data).toMatchObject({ status: 200, space: { id: gestion.id } });
    const connectUrl = new URL((session.data.body as { connect_url: string }).connect_url);
    expect(readConnectToken(connectUrl.searchParams.get("token")!)?.space_id).toBe(gestion.id);

    const id = `@${orgSlug}/chat-agent`;
    const created = payload(
      await call(
        "invoke_operation",
        {
          operation_id: "createAgent",
          body: {
            manifest: {
              name: id,
              type: "agent",
              version: "0.1.0",
              schema_version: "0.1",
              display_name: "Chat agent",
              description: "Test agent",
            },
            content: "Summarize the request.",
          },
        },
        chat,
      ),
    );
    expect(created.data).toMatchObject({ status: 201, space: { id: personal.id } });
  });

  it("declares space_id on the tools that act in a space, and only those", async () => {
    const { envelope } = await rpc(headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const tools = envelope.result?.tools as Array<{
      name: string;
      inputSchema: { properties?: Record<string, unknown>; required?: string[] };
    }>;
    const spaceArg = (name: string) => {
      const schema = tools.find((t) => t.name === name)?.inputSchema;
      return Boolean(schema?.properties?.space_id) && schema!.required!.includes("space_id");
    };
    const declaresSpace = (name: string) =>
      Boolean(tools.find((t) => t.name === name)?.inputSchema.properties?.space_id);
    // The operation a call names decides: an organization-level one takes no `space_id`.
    for (const name of ["invoke_operation", "describe"]) {
      expect(declaresSpace(name)).toBe(true);
      expect(spaceArg(name)).toBe(false);
    }
    expect(declaresSpace("get_me")).toBe(true);
    expect(declaresSpace("get_runtime_capabilities")).toBe(false);

    // The schema carries the spaces: clients truncate server instructions.
    const spaceId = tools.find((t) => t.name === "invoke_operation")!.inputSchema.properties!
      .space_id as { enum: string[]; description: string };
    expect(spaceId.enum.sort()).toEqual([defaultSpaceId, gestion.id, lecture.id].sort());
    expect(spaceId.description).toContain("Gestion (`" + gestion.id + "`, role admin)");

    // A tool some spaces grant names them; one every space grants names none.
    const described = (name: string) =>
      (tools.find((t) => t.name === name) as { description?: string } | undefined)?.description;
    const invoke = described("invoke_operation")!;
    // Leading, so a client capping long descriptions keeps it.
    expect(invoke.startsWith("Available in:")).toBe(true);
    expect(invoke).toContain(gestion.id);
    expect(invoke).not.toContain(lecture.id);
    expect(described("read")).not.toContain("Available in:");
    // Validation goes with an import or an inline run: offered where one holds, not to a viewer.
    const validate = described("validate_package_file")!;
    expect(validate).toContain(gestion.id);
    expect(validate).not.toContain(lecture.id);
  });

  it("takes no space_id for an organization-level operation, and never names a space for it", async () => {
    const described = payload(await call("describe", { kind: "operation", id: "listModels" }));
    expect(described.isError).toBe(false);
    expect(described.data.scope).toBe("organization");
    expect(described.data.space).toBeUndefined();

    const listed = payload(await call("invoke_operation", { operation_id: "listModels" }));
    expect(listed.isError).toBe(false);
    expect(listed.data.status).toBe(200);
    expect(listed.data.space).toBeUndefined();

    expect((await drainAudits(5_000)).drained).toBe(true);
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, "mcp.operation.invoked"),
          eq(auditEvents.resourceId, "listModels"),
        ),
      );
    expect(audit?.spaceId).toBeNull();
    expect(audit?.after).toMatchObject({ spaceId: null });
  });

  it("describes operations given as `ids` in the space a lone describe of each enters", async () => {
    // Organization-level only: no space entered, even one named.
    const orgLevel = await call("describe", {
      kind: "operation",
      ids: ["listModels"],
      space_id: gestion.id,
    });
    expect(payload(orgLevel).data.items).toEqual([
      expect.objectContaining({ id: "listModels", scope: "organization" }),
    ]);
    expect(orgLevel.result?._meta).toMatchObject({ [OPERATION_SPACES_META_KEY]: [] });

    // One space operation among them: the named space is entered, as describing it alone would.
    const mixed = await call("describe", {
      kind: "operation",
      ids: ["listModels", "listAgents"],
      space_id: gestion.id,
    });
    expect(payload(mixed).data.items).toEqual([
      expect.objectContaining({ id: "listModels" }),
      expect.objectContaining({ id: "listAgents", scope: "request" }),
    ]);
    expect(mixed.result?._meta).toMatchObject({ [OPERATION_SPACES_META_KEY]: [gestion.id] });
  });

  it("describes space-dependent operations before asking for a destination, then enforces the actual route", async () => {
    for (const [id, route] of [
      ["getMyContext", "/api/me/context"],
      ["listMyIntegrationPins", "/api/me/integration-pins"],
      ["listAgents", "/api/agents"],
    ] as const) {
      const rest = await app.request(route, { headers: { ...headers, "X-Space-Id": gestion.id } });
      expect(rest.status).toBe(200);
      const described = payload(await call("describe", { kind: "operation", id }));
      expect(described.isError).toBe(false);
      expect(described.data.scope).toBe("request");
      expect(described.data.space).toBeUndefined();
      const missing = await call("invoke_operation", { operation_id: id });
      expect(payload(missing).data).toMatchObject({
        code: "missing_argument",
        arguments: ["space_id"],
      });
      expect(payload(missing).data.accepted).toEqual(expect.arrayContaining([gestion.id]));
      const resolved = await call("invoke_operation", { operation_id: id, space_id: gestion.id });
      expect(payload(resolved).data).toMatchObject({
        status: 200,
        space: { id: gestion.id },
        body: await rest.json(),
      });
      expect(resolved.result?._meta).toMatchObject({ [OPERATION_SPACES_META_KEY]: [gestion.id] });
    }
  });

  it("enters a target named by the route and records that team's actual data and audit scope", async () => {
    const rest = await app.request(`/api/spaces/${gestion.id}/members`, { headers });
    expect(rest.status).toBe(200);
    const listed = await call("invoke_operation", {
      operation_id: "listSpaceMembers",
      path_params: { id: gestion.id },
    });
    expect(payload(listed).data).toMatchObject({
      status: 200,
      body: await rest.json(),
      space: { id: gestion.id },
    });
    expect(listed.result?._meta).toMatchObject({ [OPERATION_SPACES_META_KEY]: [gestion.id] });
    expect((await drainAudits(5_000)).drained).toBe(true);
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.action, "mcp.operation.invoked"),
          eq(auditEvents.resourceId, "listSpaceMembers"),
        ),
      );
    expect(audit?.spaceId).toBe(gestion.id);
    expect(audit?.after).toMatchObject({ spaceId: gestion.id });
  });

  it("dispatches a webhook in the space its body or filter already names", async () => {
    const created = payload(
      await call("invoke_operation", {
        operation_id: "createWebhook",
        body: {
          level: "space",
          spaceId: gestion.id,
          events: ["run.success"],
          url: "https://example.com/hook",
        },
      }),
    );
    expect(created.data).toMatchObject({ status: 201, space: { id: gestion.id } });
    const rest = await app.request(`/api/webhooks?spaceId=${gestion.id}`, {
      headers: { ...headers, "X-Space-Id": gestion.id },
    });
    expect(rest.status).toBe(200);
    const listed = await call("invoke_operation", {
      operation_id: "listWebhooks",
      query: { spaceId: gestion.id },
    });
    expect(payload(listed).data).toMatchObject({
      status: 200,
      space: { id: gestion.id },
      body: await rest.json(),
    });
    expect(listed.result?._meta).toMatchObject({ [OPERATION_SPACES_META_KEY]: [gestion.id] });
  });

  it("refuses validate_package_file in a space where the caller neither imports nor composes", async () => {
    const refused = payload(
      await call("validate_package_file", { file_uri: "appfile://fil_x", space_id: lecture.id }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data.code).toBe("not_granted");
    expect(refused.data.granted_in).toContain(gestion.id);
  });

  it("requires space_id on a read as on a write, and names the space read", async () => {
    const missing = payload(await call("invoke_operation", { operation_id: "listAgents" }));
    expect(missing.isError).toBe(true);
    expect(missing.data.code).toBe("missing_argument");
    expect(missing.data.error as string).toContain("space_id is required");
    expect(missing.data.accepted as string[]).toContain(defaultSpaceId);

    const nulled = payload(
      await call("invoke_operation", { operation_id: "listAgents", space_id: null }),
    );
    expect(nulled.data).toMatchObject({ code: "missing_argument", arguments: ["space_id"] });

    const inGestion = payload(
      await call("invoke_operation", { operation_id: "listAgents", space_id: gestion.id }),
    );
    expect((inGestion.data.space as { id: string }).id).toBe(gestion.id);
  });

  it("refuses a space the caller does not reach, listing the ones it does", async () => {
    const res = payload(
      await call("invoke_operation", {
        operation_id: "listAgents",
        space_id: foreign.id,
      }),
    );
    expect(res.isError).toBe(true);
    expect(res.data.code).toBe("unknown_space");
    expect(res.data.error as string).toContain("Unknown space_id");
    expect(res.data.accepted as string[]).toContain(lecture.id);
  });

  it("refuses a write in the space whose role lacks it, naming where it is granted", async () => {
    const described = payload(
      await call("describe", { kind: "operation", id: "createAgent", space_id: defaultSpaceId }),
    );
    expect(described.data.granted).toBe(false);
    expect(described.data.granted_in).toEqual([gestion.id]);
    expect(described.data.hint as string).toContain(NO_FALLBACK_FRAGMENT);

    const refused = payload(
      await call("invoke_operation", {
        operation_id: "createAgent",
        space_id: defaultSpaceId,
        body: {},
      }),
    );
    expect(refused.isError).toBe(true);
    expect(refused.data.status).toBe(403);
    expect(refused.data.code).toBe("not_granted");
    expect(refused.data.granted_in).toEqual([gestion.id]);
    expect(refused.data.hint as string).toContain(NO_FALLBACK_FRAGMENT);

    // The same write named in Gestion passes the guard (the empty body is the
    // route's own 400, after the permission).
    const allowed = payload(
      await call("invoke_operation", {
        operation_id: "createAgent",
        space_id: gestion.id,
        body: {},
      }),
    );
    expect(allowed.data.status).not.toBe(403);
    expect((allowed.data.space as { id: string }).id).toBe(gestion.id);
  });

  it("hands run_and_wait its arguments without space_id, so the launch reaches the route", async () => {
    const res = await call("run_and_wait", {
      kind: "agent",
      scope: "@nobody",
      name: "missing",
      space_id: gestion.id,
    });
    // Not the launcher's own unknown-argument refusal: the route answered.
    expect(res.error).toBeUndefined();
    const launched = payload(res);
    expect(launched.isError).toBe(true);
    expect(JSON.stringify(launched.data)).not.toContain("space_id");
    expect(launched.data.status).toBe(404);
    // A failed launch names its space too: the model must not look for the agent elsewhere unasked.
    expect((launched.data.space as { id: string }).id).toBe(gestion.id);
  });

  it("applies the role the admission read, not the listing's, to the tool's own grant", async () => {
    // Demoted to viewer between the listing and the admission of this request.
    const listSpaces = spacesService.listSpacesForPrincipal;
    const spy = spyOn(spacesService, "listSpacesForPrincipal").mockImplementation(
      async (...args) => {
        const listed = await listSpaces(...args);
        await db
          .update(spaceMembers)
          .set({ presetRole: "viewer" })
          .where(and(eq(spaceMembers.spaceId, gestion.id), eq(spaceMembers.userId, callerId)));
        return listed;
      },
    );
    try {
      const res = payload(
        await call("invoke_operation", { operation_id: "listAgents", space_id: gestion.id }),
      );
      expect(res.isError).toBe(true);
      expect(res.data.error as string).toContain("Gestion");
    } finally {
      spy.mockRestore();
    }
  });

  it("re-checks the tool's own grant in the space named: a viewer cannot invoke", async () => {
    const res = payload(
      await call("invoke_operation", { operation_id: "listAgents", space_id: lecture.id }),
    );
    expect(res.isError).toBe(true);
    expect(res.data.error as string).toContain("Lecture");
    expect(res.data.granted_in as string[]).toContain(gestion.id);
    expect(res.data.granted_in as string[]).not.toContain(lecture.id);
  });

  it("answers search for the space named, a denied row naming where it is granted", async () => {
    const res = payload(
      await call("search", {
        query: "createAgent",
        limit: 5,
        kinds: ["operation"],
        space_id: defaultSpaceId,
      }),
    );
    const row = (
      res.data.operations as { denied: Array<{ id: string; granted_in?: string[] }> }
    ).denied.find((op) => op.id === "createAgent");
    expect(row?.granted_in).toEqual([gestion.id]);

    // Granted where it is searched: that space.
    const everywhere = payload(
      await call("search", {
        query: "listAgents",
        limit: 5,
        kinds: ["operation"],
        space_id: gestion.id,
      }),
    );
    const listed = (
      everywhere.data.operations as { items: Array<{ id: string; granted_in?: string[] }> }
    ).items.find((op) => op.id === "listAgents");
    expect(listed).toBeDefined();
    expect(listed!.granted_in).toEqual([gestion.id]);
  });

  it("lets search omit space_id: an operation granted in one space is listed, naming it", async () => {
    const { envelope } = await rpc(headers, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    const schema = (
      envelope.result?.tools as Array<{
        name: string;
        inputSchema: { properties: Record<string, unknown>; required?: string[] };
      }>
    ).find((t) => t.name === "search")!.inputSchema;
    expect(schema.properties.space_id).toBeDefined();
    expect(schema.required ?? []).not.toContain("space_id");

    const across = payload(await call("search", { query: "createAgent", kinds: ["operation"] }));
    const operations = across.data.operations as {
      items: Array<{ id: string; granted_in: string[] }>;
      denied?: Array<{ id: string }>;
    };
    expect(operations.items.find((op) => op.id === "createAgent")?.granted_in).toEqual([
      gestion.id,
    ]);
    expect((operations.denied ?? []).map((op) => op.id)).not.toContain("createAgent");
  });

  it("re-checks kind:inline as its own act: an operator runs agents, not inline runs", async () => {
    const res = payload(
      await call("run_and_wait", {
        kind: "inline",
        prompt: "noop",
        space_id: defaultSpaceId,
      }),
    );
    expect(res.isError).toBe(true);
    expect(res.data.error as string).toContain('kind:"inline"');
    expect(res.data.granted_in).toEqual([gestion.id]);
  });

  it("refuses a caller who reaches no space, rather than landing on the default one", async () => {
    const owner = await createTestContext();
    const guest = await memberContext(owner, "guest");
    const { status } = await rpc(
      { Cookie: guest.cookie, "X-Org-Id": owner.orgId },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    );
    expect(status).toBe(403);
  });

  it("uses the sole reachable space without asking for it again", async () => {
    const owner = await createTestContext();
    const solo = await memberContext(owner, "guest");
    const only = await seedSpace({ orgId: owner.orgId, name: "Solo", visibility: "closed" });
    await seedSpaceMember({ spaceId: only.id, userId: solo.user.id, presetRole: "admin" });
    const soloHeaders = { Cookie: solo.cookie, "X-Org-Id": owner.orgId };

    const resolved = payload(
      await call("invoke_operation", { operation_id: "listAgents" }, soloHeaders),
    );
    expect(resolved.isError).toBe(false);
    expect(resolved.data).toMatchObject({ status: 200, space: { id: only.id } });

    const named = payload(
      await call(
        "invoke_operation",
        { operation_id: "listAgents", space_id: only.id },
        soloHeaders,
      ),
    );
    expect(named.data.status).toBe(200);
    expect((named.data.space as { id: string }).id).toBe(only.id);
  });

  /** POST to the space-pinned URL `/api/mcp/o/:org/s/:space`. */
  const atUrl = async (space: string, message: Record<string, unknown>, h = headers) => {
    const res = await app.request(`/api/mcp/o/${h["X-Org-Id"]}/s/${space}`, {
      method: "POST",
      headers: { ...h, "content-type": "application/json", Accept: MCP_ACCEPT },
      body: JSON.stringify(message),
    });
    const text = await res.text();
    return { status: res.status, envelope: (text ? JSON.parse(text) : {}) as JsonRpcEnvelope };
  };
  const listAgents = { name: "invoke_operation", arguments: { operation_id: "listAgents" } };

  it("pins a connection by its URL: no space_id, every call in that space", async () => {
    const listed = await atUrl(gestion.id, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const invoke = (
      listed.envelope.result?.tools as Array<{
        name: string;
        inputSchema: { properties?: Record<string, unknown> };
      }>
    ).find((t) => t.name === "invoke_operation");
    expect(invoke?.inputSchema.properties?.space_id).toBeUndefined();

    // Operator in the default space, admin in Gestion: the URL decides.
    const { envelope } = await atUrl(gestion.id, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "invoke_operation", arguments: { operation_id: "createAgent", body: {} } },
    });
    expect(payload(envelope).data.status).not.toBe(403);

    // The URL decides: a `space_id` is not an argument there.
    const named = await atUrl(gestion.id, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "invoke_operation",
        arguments: { operation_id: "listAgents", space_id: defaultSpaceId },
      },
    });
    const refusal = payload(named.envelope);
    expect(refusal.isError).toBe(true);
    expect(refusal.data.code).toBe("unknown_argument");
    expect(refusal.data.arguments).toEqual(["space_id"]);
    expect(refusal.data.error as string).toContain("Unknown argument(s): space_id");
    expect(refusal.data.hint as string).toContain("pinned");
  });

  it("refuses a URL naming a space the caller holds no role in", async () => {
    const { status } = await atUrl(foreign.id, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: listAgents,
    });
    expect(status).toBe(403);
  });

  it("refuses a URL space that is not the API key's space", async () => {
    const key = await seedApiKey({
      orgId: headers["X-Org-Id"]!,
      spaceId: defaultSpaceId,
      createdBy: callerId,
      scopes: ["mcp:read", "mcp:invoke", "agents:read"],
    });
    const keyHeaders = { Authorization: `Bearer ${key.rawKey}`, "X-Org-Id": headers["X-Org-Id"]! };
    const agree = await atUrl(
      defaultSpaceId,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: listAgents },
      keyHeaders,
    );
    expect(payload(agree.envelope).data.status).toBe(200);
    const disagree = await atUrl(
      gestion.id,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: listAgents },
      keyHeaders,
    );
    expect(disagree.status).toBe(403);
  });

  it("describes the space-pinned URL with the space's own resource", async () => {
    const org = headers["X-Org-Id"]!;
    const res = await app.request(
      `/.well-known/oauth-protected-resource/api/mcp/o/${org}/s/${gestion.id}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string };
    expect(body.resource).toBe(`${APP_BASE}/api/mcp/o/${org}/s/${gestion.id}`);
  });

  it("names two spaces with the same name by their ids", async () => {
    const orgId = headers["X-Org-Id"]!;
    const twin = await seedSpace({ orgId, name: "Gestion", visibility: "closed" });
    await seedSpaceMember({ spaceId: twin.id, userId: callerId, presetRole: "admin" });

    const refused = payload(
      await call("invoke_operation", {
        operation_id: "createAgent",
        space_id: defaultSpaceId,
        body: {},
      }),
    );
    expect(refused.data.code).toBe("not_granted");
    expect([...(refused.data.granted_in as string[])].sort()).toEqual([gestion.id, twin.id].sort());
  });
});

const NO_FALLBACK_FRAGMENT = "Do not retry in another space on your own";
