// SPDX-License-Identifier: Apache-2.0

/**
 * `GET /api/integrations/{packageId}/unused-access` and its organization twin: the agents active in
 * a space that declare the integration and never called it over what the journal keeps, and the
 * tools the others select and never called.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions, packages, runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  memberHolding,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedApiKey,
  seedOrgOffer,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSpace,
  seedSpaceGrant,
  seedSpacePackage,
  seedUnreachableSpace,
} from "../../helpers/seed.ts";
import { agentSelectingTools } from "../../helpers/integration-manifests.ts";
import { journalCall } from "../../helpers/journal-calls.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import type { UnusedAccess } from "../../../src/services/connection-usage.ts";
import { listActivePackages } from "../../../src/services/space-packages.ts";

const app = getTestApp();

const CRM = "@unused/crm";
const DAY = 86_400_000;

describe("integration unused access", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "unused" });
    await seedPackage({ id: CRM, orgId: ctx.orgId, type: "integration" });
  });

  const spaceDoor = `/api/integrations/${CRM}/unused-access`;
  const orgDoor = () => `/api/orgs/${ctx.orgId}/integrations/${CRM}/unused-access`;
  const get = (path: string, headers = authHeaders(ctx)) => app.request(path, { headers });

  async function unused(door = spaceDoor, headers = authHeaders(ctx)): Promise<UnusedAccess> {
    const res = await get(door, headers);
    expect(res.status).toBe(200);
    return (await res.json()) as UnusedAccess;
  }

  /** An agent active in `spaces` (the default one) selecting `tools` of the integration. */
  async function agent(
    name: string,
    tools: string[] | "*",
    spaces: string[] = [ctx.defaultSpaceId],
    integrationId = CRM,
  ): Promise<string> {
    const id = `@unused/${name}`;
    const manifest = agentSelectingTools(integrationId, tools, { name: id });
    await seedPackage({
      id,
      orgId: ctx.orgId,
      draftManifest: { ...manifest, display_name: `The ${name}` },
    });
    for (const spaceId of spaces) await seedSpacePackage(spaceId, id);
    return id;
  }

  async function calls(
    packageId: string,
    call: Parameters<typeof journalCall>[2] = {},
    spaceId = ctx.defaultSpaceId,
  ): Promise<void> {
    const run = await seedRun({ packageId, orgId: ctx.orgId, spaceId });
    await journalCall(ctx, CRM, { runId: run.id, spaceId, ...call });
  }

  it("tells the agents that never called it from the tools the others never called", async () => {
    const idle = await agent("idle", ["search"]);
    const busy = await agent("busy", ["search", "create", "delete"]);
    const thorough = await agent("thorough", ["search"]);
    await agent("elsewhere", ["search"], [ctx.defaultSpaceId], "@unused/other");
    // Not active here: no access to report.
    const off = await agent("off", ["search"], []);
    await seedSpacePackage(ctx.defaultSpaceId, off, { enabled: false });
    const at = new Date(Date.now() - 20 * DAY);
    await calls(busy, { at });
    await calls(busy, { tool: "create", toolError: true });
    await calls(thorough);
    // A listing is no call.
    await calls(idle, { mcp: { method: "tools/list" } });

    expect(await unused()).toEqual({
      calls_recorded: true,
      calls_recorded_since: at.toISOString(),
      declaring_agents: 3,
      unattributed_calls: 0,
      agents_without_call: [
        {
          spaceId: ctx.defaultSpaceId,
          agent_package_id: idle,
          name: "The idle",
          version_created_at: null,
        },
      ],
      agents_with_unused_tools: [
        {
          spaceId: ctx.defaultSpaceId,
          agent_package_id: busy,
          name: "The busy",
          version_created_at: null,
          tools: ["delete"],
        },
      ],
    });
  });

  it("claims no tool unused where the runner's own requests are what is recorded", async () => {
    // Same agent, same integration: through the MITM listener in one space, by tool in the other. One
    // such request is enough: it may have used any tool.
    const second = await seedSpace({ orgId: ctx.orgId, name: "Second" });
    const id = await agent("busy", ["search", "create"], [ctx.defaultSpaceId, second.id]);
    await calls(id);
    await calls(id, { tool: null, outcome: "204" });
    await calls(id, {}, second.id);

    expect((await unused(orgDoor())).agents_with_unused_tools).toEqual([
      {
        spaceId: second.id,
        agent_package_id: id,
        name: "The busy",
        version_created_at: null,
        tools: ["create"],
      },
    ]);
  });

  it("counts the calls of deleted runs, whose agent is no longer known", async () => {
    const id = await agent("busy", ["search"]);
    const run = await seedRun({
      packageId: id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
    });
    await journalCall(ctx, CRM, { runId: run.id });
    await journalCall(ctx, CRM, { runId: run.id, mcp: { method: "tools/list" } });
    // No run at all, and one of a deleted agent: neither hides an agent of the list.
    await journalCall(ctx, CRM);
    await seedPackage({ id: "@unused/gone", orgId: ctx.orgId });
    await calls("@unused/gone");
    await db.delete(packages).where(eq(packages.id, "@unused/gone"));
    expect(await unused()).toMatchObject({ unattributed_calls: 0, agents_without_call: [] });

    const res = await app.request(`/api/agents/${id}/runs`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);

    expect(await unused()).toMatchObject({
      unattributed_calls: 1,
      agents_without_call: [{ agent_package_id: id }],
    });
  });

  it("counts no call as a deleted run's when its run lives in another space, nor a conversation's", async () => {
    const home = await seedSpace({ orgId: ctx.orgId, name: "Home" });
    await seedPackage({ id: "@unused/mine", orgId: ctx.orgId });
    const run = await seedRun({ packageId: "@unused/mine", orgId: ctx.orgId, spaceId: home.id });
    await journalCall(ctx, CRM, { runId: run.id });
    expect(await unused()).toMatchObject({ unattributed_calls: 0 });

    // The journal outlives the conversation and its messages.
    await db.insert(chatSessions).values({ id: "chat_1", orgId: ctx.orgId, userId: ctx.user.id });
    const message = await seedRun({
      packageId: "@unused/mine",
      orgId: ctx.orgId,
      spaceId: home.id,
      userId: ctx.user.id,
      messageSessionId: "chat_1",
      status: "success",
    });
    await journalCall(ctx, CRM, { runId: message.id });
    await db.delete(runs).where(eq(runs.id, message.id));
    expect(await unused()).toMatchObject({ unattributed_calls: 0 });
  });

  it("claims nothing on an integration whose calls the platform does not record", async () => {
    const restore = await installRuntimeBoundSystemPackages();
    try {
      for (const integration of ["platform", "sandbox"])
        await agent(`uses-${integration}`, ["log"], undefined, `@appstrate/${integration}`);
      // The space's history alone would make every agent look idle.
      await calls(await agent("busy", ["search"]));

      const read = (id: string) => unused(spaceDoor.replace(CRM, id));
      expect(await read("@appstrate/platform")).toMatchObject({
        calls_recorded: false,
        declaring_agents: 1,
        unattributed_calls: 0,
        agents_without_call: [],
        agents_with_unused_tools: [],
      });
      expect(await read("@appstrate/sandbox")).toMatchObject({
        calls_recorded: true,
        agents_without_call: [{ agent_package_id: "@unused/uses-sandbox" }],
      });
    } finally {
      restore();
    }
  });

  it("invents no list for a wildcard, nor claims a tool the journal never names", async () => {
    const all = await agent("all", "*");
    const http = await agent("http", ["api_call", "api_upload__main", "search"]);
    await calls(all);
    await calls(http);

    expect(await unused()).toMatchObject({
      declaring_agents: 2,
      agents_without_call: [],
      agents_with_unused_tools: [],
    });
  });

  it("reads the definition a launch without a version runs, not the draft, and says when it was published", async () => {
    const id = await agent("published", ["draft_only"]);
    const version = await seedPublishedVersion(id, "1.0.0", {
      manifest: agentSelectingTools(CRM, ["search", "released"], { name: id, version: "1.0.0" }),
    });
    await calls(id);

    expect((await unused()).agents_with_unused_tools).toMatchObject([
      { tools: ["released"], version_created_at: version.createdAt.toISOString() },
    ]);
  });

  it("counts every call the journal holds, none of another organization", async () => {
    const id = await agent("idle", ["search"]);
    // Past the retention window, not swept yet.
    const at = new Date(Date.now() - 95 * DAY);
    await calls(await agent("ancient", ["search"]), { at });
    const outside = await createTestContext({ orgSlug: "outside" });
    const run = await seedRun({
      packageId: id,
      orgId: outside.orgId,
      spaceId: outside.defaultSpaceId,
    });
    await journalCall(outside, CRM, { runId: run.id });

    expect(await unused()).toMatchObject({
      calls_recorded_since: at.toISOString(),
      agents_without_call: [{ agent_package_id: id }],
    });
  });

  it("answers who configures integrations and reads agents, by session only", async () => {
    await agent("idle", ["search"]);
    const status = async (headers: Record<string, string>, door = spaceDoor) =>
      (await get(door, headers)).status;

    for (const [role, expected] of [
      ["builder", 200],
      ["operator", 403],
    ] as const) {
      const member = await memberContext(ctx, "member", role);
      expect([role, await status(authHeaders(member))]).toEqual([role, expected]);
    }
    // Which tools an agent selects is agent content.
    const configures = await memberHolding(ctx, ["integrations:configure"]);
    expect(await status(authHeaders(configures))).toBe(403);
    expect(await status({ Cookie: configures.cookie }, orgDoor())).toBe(404);

    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["integrations:read", "agents:read"],
    });
    expect(await status({ Authorization: `Bearer ${key.rawKey}` })).toBe(403);
    expect(await status(authHeaders(ctx, { "X-View-As": "org_role=member" }))).toBe(403);
    expect((await get(`${spaceDoor}?start_date=2026-01-01T00:00:00Z`)).status).toBe(400);
    expect((await get(spaceDoor.replace(CRM, "@unused/absent"))).status).toBe(404);
  });

  it("across spaces, judges each agent in each space the caller governs", async () => {
    const second = await seedSpace({ orgId: ctx.orgId, name: "Second" });
    const operated = await seedSpace({ orgId: ctx.orgId, name: "Operated" });
    const personal = await seedUnreachableSpace(ctx.orgId);
    const everywhere = [ctx.defaultSpaceId, second.id, operated.id, personal];
    for (const spaceId of everywhere) await seedSpacePackage(spaceId, CRM);
    const id = await agent("roaming", ["search", "create"], everywhere);
    await calls(id, {}, second.id);
    await calls(id, {}, personal);

    const member = await memberContext(ctx, "member", "builder");
    await seedSpaceGrant({
      orgId: ctx.orgId,
      spaceId: second.id,
      userId: member.user.id,
      permissions: ["integrations:configure", "agents:read"],
    });
    const mine = await unused(orgDoor(), { Cookie: member.cookie });
    expect(mine).toMatchObject({
      declaring_agents: 1,
      agents_without_call: [{ spaceId: ctx.defaultSpaceId, agent_package_id: id }],
      agents_with_unused_tools: [{ spaceId: second.id, agent_package_id: id, tools: ["create"] }],
    });

    const owners = await unused(orgDoor());
    expect(owners.agents_without_call.map((row) => row.spaceId).sort()).toEqual(
      [ctx.defaultSpaceId, operated.id].sort(),
    );
    expect(owners.agents_with_unused_tools.map((row) => row.spaceId)).toEqual([second.id]);
  });

  describe("in a personal space", () => {
    const personalSpace = async (reader: TestContext): Promise<TestContext> => {
      const space = await seedSpace({
        orgId: ctx.orgId,
        name: "Personal",
        ownerUserId: reader.user.id,
        visibility: "private",
      });
      return { ...reader, defaultSpaceId: space.id };
    };
    const derivesIn = async (spaceId: string) =>
      (await listActivePackages(ctx.orgId, [spaceId], "agent")).map((row) => row.id);

    beforeEach(() => seedSpacePackage(ctx.defaultSpaceId, CRM));

    it("judges the agents homed there, not the ones it derives from the owner's teams", async () => {
      const home = await personalSpace(ctx);
      const used = await agent("used", ["search"]);
      const dormant = await agent("dormant", ["search"]);
      // Switched on at home by the owner: still a decision about a derived agent, not a placement.
      const chosen = await agent("chosen", ["search", "create"]);
      await seedSpacePackage(home.defaultSpaceId, chosen, { placedByOffer: true });
      await calls(used);
      await calls(chosen, {}, home.defaultSpaceId);
      const own = "@unused/own";
      await seedPackage({
        id: own,
        orgId: ctx.orgId,
        homeSpaceId: home.defaultSpaceId,
        draftManifest: {
          ...agentSelectingTools(CRM, ["search"], { name: own }),
          display_name: "Own",
        },
      });
      await seedSpacePackage(home.defaultSpaceId, own);
      expect(await derivesIn(home.defaultSpaceId)).toEqual([chosen, dormant, own, used]);

      const ownRow = {
        spaceId: home.defaultSpaceId,
        agent_package_id: own,
        name: "Own",
        version_created_at: null,
      };
      expect(await unused(spaceDoor, authHeaders(home))).toMatchObject({
        declaring_agents: 1,
        agents_without_call: [ownRow],
        agents_with_unused_tools: [],
      });

      // Each derived agent once, in the team space that gives it the access.
      const across = await unused(orgDoor());
      expect(across).toMatchObject({ declaring_agents: 4, agents_with_unused_tools: [] });
      expect(across.agents_without_call).toEqual([
        {
          spaceId: ctx.defaultSpaceId,
          agent_package_id: chosen,
          name: "The chosen",
          version_created_at: null,
        },
        {
          spaceId: ctx.defaultSpaceId,
          agent_package_id: dormant,
          name: "The dormant",
          version_created_at: null,
        },
        ownRow,
      ]);

      await calls(own, { tool: "other" }, home.defaultSpaceId);
      expect(await unused(spaceDoor, authHeaders(home))).toMatchObject({
        agents_without_call: [],
        agents_with_unused_tools: [{ ...ownRow, tools: ["search"] }],
      });
    });

    it("tells nothing of a team's agents to a member who configures only at home", async () => {
      const home = await personalSpace(await memberContext(ctx, "member", "operator"));
      const id = await agent("dormant", ["search"]);
      expect(await derivesIn(home.defaultSpaceId)).toEqual([id]);

      const nothing = {
        declaring_agents: 0,
        agents_without_call: [],
        agents_with_unused_tools: [],
      };
      expect(await unused(spaceDoor, authHeaders(home))).toMatchObject(nothing);
      expect(await unused(orgDoor(), { Cookie: home.cookie })).toMatchObject(nothing);
    });

    it("judges an agent homed there that a team has too, whose own space holds no row", async () => {
      const home = await personalSpace(ctx);
      const id = "@unused/lent";
      await seedPackage({
        id,
        orgId: ctx.orgId,
        homeSpaceId: home.defaultSpaceId,
        draftManifest: agentSelectingTools(CRM, ["search"], { name: id }),
      });
      await seedSpacePackage(ctx.defaultSpaceId, id);

      const across = await unused(orgDoor());
      expect(across.declaring_agents).toBe(1);
      expect(across.agents_without_call.map((row) => row.spaceId).sort()).toEqual(
        [ctx.defaultSpaceId, home.defaultSpaceId].sort(),
      );
    });
  });

  it("judges a platform agent and one offered to every team space where they are active", async () => {
    const shipped = "@unused/shipped";
    await seedPackage({
      id: shipped,
      orgId: null,
      source: "system",
      draftManifest: agentSelectingTools(CRM, ["search"], { name: shipped }),
    });
    const offered = await agent("offered", ["search"], []);
    await seedOrgOffer(ctx.orgId, offered);
    const second = await seedSpace({ orgId: ctx.orgId, name: "Second" });

    const across = await unused(orgDoor());
    expect(across.declaring_agents).toBe(2);
    for (const id of [offered, shipped]) {
      const spaceIds = across.agents_without_call
        .filter((row) => row.agent_package_id === id)
        .map((row) => row.spaceId);
      expect(spaceIds.sort()).toEqual([ctx.defaultSpaceId, second.id].sort());
    }
  });
});
