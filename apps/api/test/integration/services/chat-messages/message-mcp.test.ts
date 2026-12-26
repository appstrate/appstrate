// SPDX-License-Identifier: Apache-2.0

/**
 * A message's credential against the REAL organization MCP endpoint (`/api/mcp/o/:org`).
 *
 * Its ceiling is not a grant: the permission list is the union of the author's effective sets over
 * the message's spaces, and each space recomputes `(org ∪ role in that space) ∩ ceiling`. So a
 * permission held in one space is in the list and still cannot act in another where the author's
 * role lacks it. It reaches the message's spaces alone, and each request acts in one of them. The
 * author here is `operator` in the default space, `admin` in "Gestion" and `viewer` in "Lecture";
 * the message's spaces are the first two (a viewer holds no `chat:write`).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packageDistTags, runs, spaces } from "@appstrate/db/schema";
import { zipArtifact } from "@appstrate/core/zip";
import { computeIntegrity } from "@appstrate/core/integrity";
import * as storage from "@appstrate/db/storage";
import {
  AGENT_PACKAGES_BUCKET,
  versionZipKey,
} from "../../../../src/services/package-storage-keys.ts";
import { getTestApp } from "../../../helpers/app.ts";
import { db, truncateAll } from "../../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../../helpers/auth.ts";
import {
  seedAgent,
  seedPackage,
  seedPackageVersion,
  seedRun,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
} from "../../../helpers/seed.ts";
import { MCP_ACCEPT, type JsonRpcEnvelope } from "../../../helpers/mcp.ts";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { orgPermissions, presetPermissions } from "../../../../src/lib/permissions.ts";
import { authorNow } from "../../../../src/services/chat-messages/author.ts";
import { platformMcpAccess } from "../../../../src/services/chat-messages/platform-connection.ts";
import { reachOf, turnSpacesOf } from "../../../../src/services/chat-messages/reach.ts";
import {
  limitedConversationPermissions,
  turnPermissions,
} from "@appstrate/shared-types/chat/turn-permissions";
import { messageHeaders } from "../../../helpers/message-headers.ts";
import { platformToolsOf } from "../../../unit/services/chat-messages/pi-turn.ts";

const app = getTestApp();
await registerTestPlatformApp();

let owner: TestContext;
let caller: TestContext;
let gestion: { id: string };
let lecture: { id: string };
let ceiling: string[];

/** The message's ceiling: the union over the caller's three roles, less what the message narrows. */
const unionOf = (...presets: Array<"operator" | "admin" | "viewer">) => [
  ...new Set([
    ...orgPermissions("member"),
    ...presets.flatMap((preset) => [...presetPermissions(preset)]),
  ]),
];

/** The message's spaces: where the caller can act (Lecture's viewer holds no `chat:write`). */
const messageSpaces = () => [owner.defaultSpaceId, gestion.id];

const bearer = (
  user: TestContext,
  permissions: readonly string[],
  spaceIds: readonly string[] = messageSpaces(),
): Record<string, string> =>
  messageHeaders(user, owner.orgId, {
    permissions: [...permissions],
    spaceIds: [...spaceIds],
    restricted: false,
  });

let nextId = 1;
async function rpc(
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcEnvelope> {
  const { envelope } = await post(headers, method, params);
  return envelope;
}

async function post(
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown>,
): Promise<{ status: number; envelope: JsonRpcEnvelope }> {
  const { pathname, search } = new URL(platformMcpAccess(owner.orgId, "").url);
  // A client of its own does not say that it draws the chat's cards.
  const res = await app.request(`${pathname}${headers.Cookie ? "" : search}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", Accept: MCP_ACCEPT },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const body = await res.text();
  return { status: res.status, envelope: body ? (JSON.parse(body) as JsonRpcEnvelope) : {} };
}

async function invoke(
  headers: Record<string, string>,
  spaceId: string,
  operationId: string,
  body?: unknown,
  pathParams?: Record<string, string>,
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const envelope = await rpc(headers, "tools/call", {
    name: "invoke_operation",
    arguments: {
      operation_id: operationId,
      space_id: spaceId,
      ...(body ? { body } : {}),
      ...(pathParams ? { path_params: pathParams } : {}),
    },
  });
  const content = (envelope.result?.content as Array<{ text: string }>) ?? [];
  return {
    isError: Boolean(envelope.result?.isError),
    data: content[0] ? (JSON.parse(content[0].text) as Record<string, unknown>) : {},
  };
}

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext();
  caller = await memberContext(owner, "member", "operator");
  gestion = await seedSpace({ orgId: owner.orgId, name: "Gestion", visibility: "closed" });
  lecture = await seedSpace({ orgId: owner.orgId, name: "Lecture", visibility: "closed" });
  await seedSpaceMember({ spaceId: gestion.id, userId: caller.user.id, presetRole: "admin" });
  await seedSpaceMember({ spaceId: lecture.id, userId: caller.user.id, presetRole: "viewer" });
  ceiling = turnPermissions(unionOf("operator", "admin", "viewer"), { skillDiscovery: true });
});

describe("a message on the organization's MCP endpoint", () => {
  it("carries a permission only one space grants, without lending it to another", async () => {
    // The ceiling holds `agents:write` (Gestion's admin) though the default space's operator lacks it.
    expect(presetPermissions("operator")).not.toContain("agents:write");
    expect(ceiling).toContain("agents:write");
    const headers = bearer(caller, ceiling);

    // Named in Gestion, the write is decided there, by the admin role: the guard passes
    // (the empty body is the route's own 400, after the permission).
    const inGestion = await invoke(headers, gestion.id, "createAgent", {});
    expect(inGestion.data.status).not.toBe(403);
    expect(inGestion.data.code).not.toBe("not_granted");
    expect((inGestion.data.space as { id: string }).id).toBe(gestion.id);

    // Named in the default space, the same write is refused there: never served by Gestion's grant.
    const inDefault = await invoke(headers, owner.defaultSpaceId, "createAgent", {});
    expect(inDefault.isError).toBe(true);
    expect(inDefault.data.code).toBe("not_granted");
    expect(inDefault.data.status).toBe(403);
    expect(inDefault.data.granted_in).toEqual([gestion.id]);
    expect((inDefault.data.space as { id: string }).id).toBe(owner.defaultSpaceId);
  });

  it("refuses a space outside the bearer's allowlist (a viewer there) like one the caller does not reach", async () => {
    const headers = bearer(caller, ceiling);
    // The caller reaches Lecture as a viewer, who holds no `chat:write`: the chat acts nowhere there.
    expect(presetPermissions("viewer")).not.toContain("chat:write");
    const inLecture = await invoke(headers, lecture.id, "listAgents");
    expect(inLecture.isError).toBe(true);
    expect(inLecture.data.code).toBe("unknown_space");
    expect(inLecture.data.accepted as string[]).not.toContain(lecture.id);
    expect(inLecture.data.accepted as string[]).toContain(gestion.id);

    const foreign = await seedSpace({ orgId: owner.orgId, name: "Foreign", visibility: "closed" });
    const unknown = await invoke(headers, foreign.id, "listAgents");
    expect(unknown.isError).toBe(true);
    expect(unknown.data.code).toBe("unknown_space");
    expect(unknown.data.accepted as string[]).not.toContain(foreign.id);
  });

  it("enters no space outside its allowlist, though the caller reaches it", async () => {
    // The caller is an admin in Gestion; the bearer allowlists the default space alone.
    const headers = bearer(caller, ceiling, [owner.defaultSpaceId]);
    const named = await invoke(headers, gestion.id, "listAgents");
    expect(named.isError).toBe(true);
    expect(named.data.code).toBe("unknown_space");
    expect(named.data.accepted as string[]).toEqual([owner.defaultSpaceId]);
  });

  it("refuses an empty allowlist without claiming the caller holds no role", async () => {
    const { status, envelope } = await post(bearer(caller, ceiling, []), "tools/list", {});
    expect(status).toBe(403);
    expect(JSON.stringify(envelope)).toContain("this credential reaches");
  });

  it("serves an external org-wide client every space it reaches, the viewer one included", async () => {
    const envelope = await rpc(
      { Cookie: caller.cookie, "X-Org-Id": owner.orgId },
      "tools/list",
      {},
    );
    const tools = envelope.result?.tools as Array<{
      name: string;
      inputSchema: { properties: { space_id: { enum: string[] } } };
    }>;
    const listed = tools.find((tool) => tool.name === "invoke_operation")!.inputSchema.properties
      .space_id.enum;
    expect(listed).toContain(lecture.id);
  });

  it("lists the skills of the bearer's spaces alone", async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const seedSkill = async (id: string, name: string, spaceId: string) => {
      await seedPackage({
        id,
        orgId: owner.orgId,
        type: "skill",
        homeSpaceId: spaceId,
        draftManifest: { name: id, version: "0.0.0", type: "skill" },
        draftContent: `---\nname: ${name}\ndescription: ${name}.\n---\nBody\n`,
      });
      await seedSpacePackage(spaceId, id);
      const manifest = { name: id, version: "1.0.0", type: "skill" };
      const zip = zipArtifact({
        "manifest.json": encode(JSON.stringify(manifest)),
        "SKILL.md": encode(`---\nname: ${name}\ndescription: ${name}.\n---\nBody\n`),
      });
      await storage.uploadFile(AGENT_PACKAGES_BUCKET, versionZipKey(id, "1.0.0"), zip);
      const row = await seedPackageVersion({
        packageId: id,
        version: "1.0.0",
        manifest,
        integrity: computeIntegrity(zip),
        artifactSize: zip.byteLength,
      });
      await db.insert(packageDistTags).values({ packageId: id, tag: "latest", versionId: row.id });
    };
    await seedSkill("@chatorg/in-gestion", "in-gestion", gestion.id);
    await seedSkill("@chatorg/in-lecture", "in-lecture", lecture.id);

    const listUris = async (headers: Record<string, string>) => {
      const envelope = await rpc(headers, "skills/list", {});
      return (envelope.result?.skills as Array<{ uri: string }>).map((entry) => entry.uri);
    };
    const chat = await listUris(bearer(caller, ceiling));
    expect(chat.some((uri) => uri.startsWith(`skill://${gestion.id}/`))).toBe(true);
    expect(chat.some((uri) => uri.startsWith(`skill://${lecture.id}/`))).toBe(false);
    // An external client reads every space it reaches.
    const external = await listUris({ Cookie: caller.cookie, "X-Org-Id": owner.orgId });
    expect(external.some((uri) => uri.startsWith(`skill://${lecture.id}/`))).toBe(true);
  });

  it("refuses the write in Gestion too to a bearer without `agents:write`", async () => {
    const narrowed = ceiling.filter((permission) => permission !== "agents:write");
    const refused = await invoke(bearer(caller, narrowed), gestion.id, "createAgent", {});
    expect(refused.isError).toBe(true);
    expect(refused.data.code).toBe("not_granted");
  });

  it("reads the space an org-wide list names, never the spaces it does not (the chat records the named one only)", async () => {
    // One run of the caller's in the default space and one in Gestion: both readable by the caller.
    const runIn = async (spaceId: string) => {
      const pkg = await seedPackage({
        id: `@chatorg/agent-${crypto.randomUUID().slice(0, 8)}`,
        orgId: owner.orgId,
        homeSpaceId: spaceId,
        createdBy: owner.user.id,
      });
      await seedSpacePackage(spaceId, pkg.id);
      return seedRun({
        packageId: pkg.id,
        orgId: owner.orgId,
        spaceId,
        userId: caller.user.id,
        status: "success",
        startedAt: new Date(),
      });
    };
    const inDefault = await runIn(owner.defaultSpaceId);
    const inGestion = await runIn(gestion.id);

    const listed = await invoke(
      bearer(caller, ceiling),
      owner.defaultSpaceId,
      "listOrgRuns",
      undefined,
      {
        orgId: owner.orgId,
      },
    );
    expect(listed.data.status).toBe(200);
    const ids = (listed.data.body as { data: Array<{ id: string }> }).data.map((row) => row.id);
    expect(ids).toContain(inDefault.id);
    expect(ids).not.toContain(inGestion.id);
  });

  it("keeps a limited conversation of an org owner off every org-level write, not off its origin space", async () => {
    const union = [...orgPermissions("owner"), ...presetPermissions("admin"), "mcp:read"];
    const limited = limitedConversationPermissions(union, orgPermissions("owner"));
    const bearerWith = (permissions: readonly string[]) =>
      bearer(owner, permissions, [owner.defaultSpaceId]);
    const space = { name: "Ventes" };
    const statusOf = async (
      permissions: readonly string[],
      operationId: string,
      body: unknown,
      pathParams?: Record<string, string>,
    ) =>
      (await invoke(bearerWith(permissions), owner.defaultSpaceId, operationId, body, pathParams))
        .data.status;

    // Limited: an org-level write is refused, whatever the org role; a space write in the origin
    // is not, and the reads the message needs stay.
    expect(await statusOf(limited, "createSpace", space)).toBe(403);
    expect(
      await statusOf(
        limited,
        "inviteMember",
        { email: "new@example.com", role: "member" },
        { orgId: owner.orgId },
      ),
    ).toBe(403);
    expect(await statusOf(limited, "createEndUser", { name: "Alice" })).toBe(201);
    expect(await statusOf(limited, "listSpaces", undefined)).toBe(200);
    // Unlimited (same allowlist kind, the caller's org grants kept): the same write goes through.
    expect(await statusOf(union, "createSpace", space)).toBe(201);
    expect(
      await statusOf(
        union,
        "inviteMember",
        { email: "new@example.com", role: "member" },
        { orgId: owner.orgId },
      ),
    ).toBe(201);
  });

  it("offers the chat get_me, which names the bearer's spaces alone", async () => {
    const headers = bearer(caller, ceiling);
    const tools = (await rpc(headers, "tools/list", {})).result?.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toContain("get_me");

    const envelope = await rpc(headers, "tools/call", {
      name: "get_me",
      arguments: { space_id: gestion.id },
    });
    expect(envelope.result?.isError).toBeFalsy();
    const content = envelope.result?.content as Array<{ text: string }>;
    const me = JSON.parse(content[0]!.text) as {
      spaces: Array<{ id: string; can: string[] }>;
      body: { space: { id: string } };
    };
    expect(me.spaces.map((space) => space.id).sort()).toEqual(messageSpaces().sort());
    expect(me.body.space.id).toBe(gestion.id);
    // Each space names what the caller's role there allows: an admin of Gestion creates
    // packages, an operator of the default space runs agents and creates none.
    const can = (spaceId: string) => me.spaces.find((space) => space.id === spaceId)!.can;
    expect(can(gestion.id)).toContain("create_packages");
    expect(can(owner.defaultSpaceId)).toContain("run_agents");
    expect(can(owner.defaultSpaceId)).not.toContain("create_packages");
    // Outside the allowlist, though the caller reaches it as a viewer: refused.
    const outside = await rpc(headers, "tools/call", {
      name: "get_me",
      arguments: { space_id: lecture.id },
    });
    expect(outside.result?.isError).toBe(true);
  });

  it("is told of its spaces by its context alone: no tool names one, whoever writes it", async () => {
    const listed = async (user: TestContext, spaceIds?: readonly string[]) =>
      JSON.stringify((await rpc(bearer(user, ceiling, spaceIds), "tools/list", {})).result?.tools);
    const tools = await listed(caller);
    for (const spaceId of [...messageSpaces(), lecture.id]) expect(tools).not.toContain(spaceId);
  });
});

describe("the platform tools of a message", () => {
  it("are refused once its run is over, though its credential still stands", async () => {
    const author = (await authorNow(owner.orgId, owner.user.id, undefined))!;
    const reach = reachOf(author, {
      spaceId: null,
      restricted: false,
      selection: { skillDiscovery: true, pinnedSkills: [] },
    });
    const { id: agentId } = await seedAgent({ orgId: owner.orgId, createdBy: owner.user.id });
    const [scope, name] = agentId.split("/");
    const run = await seedRun({
      packageId: agentId,
      orgId: owner.orgId,
      spaceId: owner.defaultSpaceId,
      userId: owner.user.id,
      status: "running",
    });
    const { Authorization } = messageHeaders(owner, owner.orgId, {
      permissions: reach.permissions,
      run: { id: run.id, injectedSkills: { skills: {} } },
    });
    const built = await platformToolsOf({
      ...platformMcpAccess(owner.orgId, Authorization!),
      organization: turnSpacesOf(
        { orgId: owner.orgId, sessionId: "chs_1", userId: owner.user.id, originSpaceId: null },
        reach,
      ),
      turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, runId: run.id },
    });
    const createSpace = (space: string) =>
      built.tool("invoke_operation").execute("call_1", {
        operation_id: "createSpace",
        body: { name: space },
      });
    const spaceNames = async () =>
      (await db.select().from(spaces).where(eq(spaces.orgId, owner.orgId))).map((row) => row.name);
    try {
      await createSpace("Before");
      expect(await spaceNames()).toContain("Before");

      await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, run.id));
      await expect(createSpace("After")).rejects.toThrow("no longer active");
      expect(await spaceNames()).not.toContain("After");
      const launch = built.tool("start_run").execute("call_2", {
        kind: "agent",
        scope,
        name,
        wait: 0,
        space_id: owner.defaultSpaceId,
        answer_to: "you",
      });
      await expect(launch).rejects.toThrow("no longer active");
    } finally {
      await built.close();
    }
  });
});
