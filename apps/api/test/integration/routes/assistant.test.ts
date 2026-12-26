// SPDX-License-Identifier: Apache-2.0

/**
 * A person's assistant: created once, theirs alone, read and changed on **My assistant**
 * (`/api/orgs/{orgId}/assistant`), launched by nobody else and never at a version.
 * Who may change it through every other door: `assistant-lock.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import {
  chatSessions,
  organizationMembers,
  organizations,
  packagePersistence,
  packages,
  runs,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { dispatchEnv } from "../../../src/lib/internal-dispatch.ts";
import {
  ensureAssistant,
  findAssistant,
  type Assistant,
} from "../../../src/services/assistant/assistant.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { convertPersonalSpaceToTeam } from "../../../src/services/spaces.ts";
import {
  addMemory,
  MAX_MEMORIES_PER_SCOPE,
  upsertPinned,
} from "../../../src/services/state/package-persistence.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, chatHeaders, runHeaders } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  seedAgent,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const app = getTestApp();
await registerTestPlatformApp();

let ctx: TestContext;
let uninstall: () => void;

beforeEach(async () => {
  await truncateAll();
  uninstall = await installRuntimeBoundSystemPackages();
  ctx = await createTestContext({ orgSlug: "acme" });
});

afterEach(() => uninstall());

const json = { "Content-Type": "application/json" };

function page(
  who: TestContext,
  path = "",
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  return app.request(`/api/orgs/${who.orgId}/assistant${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...orgOnlyHeaders(who),
      ...(init.body === undefined ? {} : json),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

interface Sheet {
  id: string;
  spaceId: string;
  instructions: string;
  skills: { id: string; version: string; display_name: string; home_space_id: string | null }[];
  model_id: string | null;
  generation: Record<string, unknown> | null;
  memory_enabled: boolean;
}

/** As **My assistant** opens: found, or created. */
async function open(who: TestContext): Promise<{ sheet: Sheet; etag: string }> {
  const res = await page(who, "", { method: "POST" });
  expect([200, 201], await res.clone().text()).toContain(res.status);
  return { sheet: (await res.json()) as Sheet, etag: res.headers.get("ETag")! };
}

async function change(who: TestContext, body: unknown, etag?: string) {
  const match = etag ?? (await open(who)).etag;
  return page(who, "", { method: "PATCH", body, headers: { "If-Match": match } });
}

async function conversation(): Promise<string> {
  const [session] = await db
    .insert(chatSessions)
    .values({ id: "chs_assistant", orgId: ctx.orgId, userId: ctx.user.id })
    .returning();
  return session!.id;
}

async function refusal(res: Response): Promise<string> {
  const { code } = (await res.json()) as { code: string };
  return `${res.status} ${code}`;
}

const savedAgents = () => db.select().from(packages).where(eq(packages.type, "agent"));

const manifestOf = async ({ packageId }: Assistant) =>
  (await db.select().from(packages).where(eq(packages.id, packageId)))[0]!.draftManifest as {
    dependencies: Record<string, Record<string, string>>;
    integrations_configuration: Record<string, { tools: string[] }>;
    display_name: string;
  };

describe("the creation of an assistant", () => {
  it("makes one agent of ten first messages at once, homed in the person's own space", async () => {
    const all = await Promise.all(
      Array.from({ length: 10 }, () => ensureAssistant(ctx.orgId, ctx.user.id)),
    );
    expect(new Set(all.map((assistant) => assistant!.packageId)).size).toBe(1);
    const agents = await savedAgents();
    expect(agents).toHaveLength(1);
    const [home] = await db.select().from(spaces).where(eq(spaces.id, agents[0]!.homeSpaceId!));
    expect(home).toMatchObject({
      ownerUserId: ctx.user.id,
      assistantPackageId: all[0]!.packageId,
    });
    expect(all[0]!.packageId).toMatch(/^@acme\/assistant-[0-9a-f]{8}$/);
  });

  it("gives it the memory tools, the launch of a run and the Appstrate tools", async () => {
    const manifest = await manifestOf(await assistantOf(ctx));
    expect(Object.keys(manifest.dependencies.integrations!)).toEqual(["@appstrate/platform"]);
    expect(manifest.integrations_configuration["@appstrate/platform"]!.tools).toEqual(
      expect.arrayContaining([
        "note",
        "pin",
        "recall_memory",
        "edit_note",
        "start_run",
        "propose_settings",
        "invoke_operation",
      ]),
    );
  });

  it("creates none for someone who left the organization, or was never in it", async () => {
    const member = await memberContext(ctx, "member");
    await db.delete(organizationMembers).where(eq(organizationMembers.userId, member.user.id));
    expect(await ensureAssistant(ctx.orgId, member.user.id)).toBeNull();
    expect(await savedAgents()).toHaveLength(0);
  });

  it("creates a new one, empty, once the person deleted theirs", async () => {
    const first = await assistantOf(ctx);
    const deleted = await app.request(`/api/packages/agents/${first.packageId}`, {
      method: "DELETE",
      headers: { ...authHeaders(ctx), "X-Space-Id": first.scope.spaceId },
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    expect(await findAssistant(ctx.orgId, ctx.user.id)).toBeNull();
    expect((await assistantOf(ctx)).packageId).not.toBe(first.packageId);
  });
});

describe("GET, POST and PATCH My assistant", () => {
  it("creates it on the first opening, and answers the same one after", async () => {
    const first = await page(ctx, "", { method: "POST" });
    expect(first.status, await first.clone().text()).toBe(201);
    const sheet = (await first.json()) as Sheet;
    expect(sheet).toMatchObject({ skills: [], model_id: null, memory_enabled: true });
    expect(sheet.instructions.length).toBeGreaterThan(0);

    for (const method of ["POST", "GET"]) {
      const again = await page(ctx, "", { method });
      expect(again.status).toBe(200);
      expect(again.headers.get("ETag")).toBe(first.headers.get("ETag")!);
      expect(await again.json()).toEqual(sheet);
    }
  });

  it("creates one of two openings at once", async () => {
    const opened = await Promise.all([1, 2].map(() => page(ctx, "", { method: "POST" })));
    expect(opened.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(await savedAgents()).toHaveLength(1);
  });

  it("creates none when read, before the first opening and after a deletion", async () => {
    // What the chat asks when it opens.
    const readsNone = async () => {
      const res = await page(ctx);
      expect(res.headers.get("ETag")).toBeNull();
      expect(await refusal(res)).toBe("404 not_found");
      expect(await findAssistant(ctx.orgId, ctx.user.id)).toBeNull();
      expect(await savedAgents()).toHaveLength(0);
    };
    await readsNone();
    const { sheet } = await open(ctx);
    const deleted = await app.request(`/api/packages/agents/${sheet.id}`, {
      method: "DELETE",
      headers: { ...authHeaders(ctx), "X-Space-Id": sheet.spaceId },
    });
    expect(deleted.status, await deleted.clone().text()).toBe(204);
    await readsNone();
  });

  it("serves anyone who may write in the chat, a guest and an operator included", async () => {
    for (const who of [
      await memberContext(ctx, "guest", "operator"),
      await memberContext(ctx, "member", "operator"),
    ]) {
      const res = await change(who, { instructions: "Answer in one line." });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await open(who)).sheet.instructions).toBe("Answer in one line.");
    }
  });

  it("shows each person their own, and nobody another's", async () => {
    const colleague = await memberContext(ctx, "admin");
    const [mine, theirs] = [await open(ctx), await open(colleague)];
    expect(mine.sheet.id).not.toBe(theirs.sheet.id);

    // The administrator and the owner of the organization, through the ordinary doors.
    for (const [who, other] of [
      [colleague, mine.sheet],
      [ctx, theirs.sheet],
    ] as const) {
      for (const spaceId of [ctx.defaultSpaceId, other.spaceId]) {
        const read = await app.request(`/api/packages/agents/${other.id}`, {
          headers: { ...authHeaders(who), "X-Space-Id": spaceId },
        });
        expect([403, 404]).toContain(read.status);
      }
      const index = await app.request(`/api/orgs/${ctx.orgId}/agents`, {
        headers: orgOnlyHeaders(who),
      });
      expect(await index.text()).not.toContain(other.id);
    }
  });

  it("refuses a role preview, and creates nothing under it", async () => {
    for (const method of ["GET", "POST"]) {
      const res = await page(ctx, "", { method, headers: { "X-View-As": "org_role=member" } });
      expect(await refusal(res)).toBe("403 assistant_dashboard_only");
    }
    expect(await findAssistant(ctx.orgId, ctx.user.id)).toBeNull();
  });

  it("refuses every credential that is not the person's own session", async () => {
    const assistant = await assistantOf(ctx);
    const run = await seedRun({
      packageId: assistant.packageId,
      orgId: ctx.orgId,
      spaceId: assistant.scope.spaceId,
      userId: ctx.user.id,
    });
    for (const headers of [
      await runHeaders(ctx, run.id),
      chatHeaders(ctx, await conversation()),
      await mcpInstanceDispatchHeaders(app, ctx),
    ]) {
      for (const method of ["GET", "POST"]) {
        const res = await app.request(`/api/orgs/${ctx.orgId}/assistant`, { method, headers });
        expect(await refusal(res)).toBe("403 dashboard_session_required");
      }
    }
  });

  it("refuses a write over a sheet that changed since it was read", async () => {
    const { etag } = await open(ctx);
    expect((await page(ctx, "", { method: "PATCH", body: { instructions: "a" } })).status).toBe(
      428,
    );
    expect((await change(ctx, { memory_enabled: false }, etag)).status).toBe(200);
    // Every setting is part of the version, not the draft alone.
    expect((await change(ctx, { instructions: "b" }, etag)).status).toBe(412);
    expect((await open(ctx)).sheet).toMatchObject({ memory_enabled: false });
  });

  it("writes several settings at once, or none when one is refused", async () => {
    await seedDefaultOrgModel(ctx);
    await publishedSkill("@acme/tone");
    const model = await firstModelId();
    const written = await change(ctx, {
      instructions: "Be brief.",
      skills: ["@acme/tone"],
      model_id: model,
      memory_enabled: false,
    });
    expect(written.status, await written.clone().text()).toBe(200);
    expect(await written.json()).toMatchObject({
      instructions: "Be brief.",
      model_id: model,
      memory_enabled: false,
      // The page says whose skill it is: that space's people write what it always loads.
      skills: [{ id: "@acme/tone", home_space_id: ctx.defaultSpaceId }],
    });

    for (const refused of [
      { instructions: "no", model_id: "00000000-0000-4000-8000-000000000000" },
      { instructions: "no", skills: ["@acme/missing"] },
      { instructions: "no", surprise: true },
      {},
    ]) {
      expect((await change(ctx, refused)).status).toBe(400);
    }
    expect((await open(ctx)).sheet).toMatchObject({ instructions: "Be brief.", model_id: model });
  });

  it("says the same of a skill out of the person's reach and of one that does not exist", async () => {
    const member = await memberContext(ctx, "member", "operator");
    const closed = await seedSpace({ orgId: ctx.orgId, name: "Closed", visibility: "private" });
    // Out of reach, without a version for one: nothing tells it from a missing one.
    await seedPackage({
      id: "@acme/hidden",
      orgId: ctx.orgId,
      homeSpaceId: closed.id,
      type: "skill",
    });
    const detail = async (id: string) => {
      const res = await change(member, { skills: [id] });
      expect(res.status).toBe(400);
      return ((await res.json()) as { detail: string }).detail.replace(id, "<id>");
    };
    const hidden = await detail("@acme/hidden");
    await seedPublishedVersion("@acme/hidden", "1.0.0");
    expect(await detail("@acme/hidden")).toBe(hidden);
    expect(await detail("@acme/missing")).toBe(hidden);
  });

  it("keeps the integrations of the assistant when its skills change", async () => {
    await publishedSkill("@acme/tone");
    const assistant = await assistantOf(ctx);
    const before = await manifestOf(assistant);
    expect((await change(ctx, { skills: ["@acme/tone"] })).status).toBe(200);
    expect((await change(ctx, { skills: [] })).status).toBe(200);
    const after = await manifestOf(assistant);
    expect(after.dependencies.integrations).toEqual(before.dependencies.integrations);
    expect(after.integrations_configuration).toEqual(before.integrations_configuration);
    expect(Object.keys(after.dependencies.skills ?? {})).toEqual([]);
  });

  it("follows the chat, not the role that writes agents", async () => {
    const statusFor = async (personalSpacePresetRole: "viewer" | "operator") => {
      await db
        .update(organizations)
        .set({ personalSpacePresetRole })
        .where(eq(organizations.id, ctx.orgId));
      const member = await memberContext(ctx, "guest");
      await ensurePersonalSpaceFor(ctx.orgId, member.user.id);
      const res = await page(member, "", { method: "POST" });
      return { status: res.status, created: !!(await findAssistant(ctx.orgId, member.user.id)) };
    };
    // A viewer writes in no chat; an operator does, and may write no agent.
    expect(await statusFor("viewer")).toEqual({ status: 403, created: false });
    expect(await statusFor("operator")).toEqual({ status: 201, created: true });
  });

  async function publishedSkill(id: string) {
    await seedPackage({
      id,
      orgId: ctx.orgId,
      type: "skill",
      draftManifest: {
        name: id,
        version: "1.0.0",
        type: "skill",
        schema_version: "0.1",
        display_name: "Tone",
        description: "How to write",
      },
      draftContent: "---\nname: tone\ndescription: How to write\n---\nWrite plainly.",
    });
    await seedPublishedVersion(id, "1.0.0");
    await seedSpacePackage(ctx.defaultSpaceId, id);
  }

  async function firstModelId() {
    const res = await app.request("/api/models", { headers: authHeaders(ctx) });
    const { data } = (await res.json()) as { data: { id: string }[] };
    return data[0]!.id;
  }
});

describe("what it remembers", () => {
  async function remembered(who: TestContext) {
    const { packageId, scope } = await assistantOf(who);
    const run = await seedRun({
      packageId,
      orgId: who.orgId,
      spaceId: scope.spaceId,
      userId: who.user.id,
      status: "success",
    });
    const actor = { type: "user" as const, id: who.user.id };
    await addMemory(packageId, scope.spaceId, who.orgId, actor, "likes short answers", run.id);
    await upsertPinned(packageId, scope.spaceId, who.orgId, actor, "projects", "Apollo", run.id);
    return { packageId, runId: run.id };
  }

  interface Memory {
    id: number;
    key: string | null;
    content: string;
    runId: string | null;
  }

  async function memories(who: TestContext): Promise<Memory[]> {
    const res = await page(who, "/memories");
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { data: Memory[] }).data;
  }

  it("lists each note and slot with what wrote it, corrects one, deletes one, forgets all", async () => {
    const { runId } = await remembered(ctx);
    const listed = await memories(ctx);
    expect(listed.map(({ key, content, runId }) => ({ key, content, runId }))).toEqual([
      { key: null, content: "likes short answers", runId },
      { key: "projects", content: "Apollo", runId },
    ]);

    const [note, slot] = listed;
    const corrected = await page(ctx, `/memories/${note!.id}`, {
      method: "PATCH",
      body: { content: "likes long answers" },
    });
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    // The person wrote it now, and no run did.
    expect(await corrected.json()).toMatchObject({ content: "likes long answers", runId: null });

    expect((await page(ctx, `/memories/${slot!.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await memories(ctx)).map(({ content }) => content)).toEqual(["likes long answers"]);

    expect((await page(ctx, "/memories", { method: "DELETE" })).status).toBe(204);
    expect(await memories(ctx)).toEqual([]);
  });

  it("says when no note fits any more, whatever its slots", async () => {
    const { packageId, runId } = await remembered(ctx);
    const { scope } = await assistantOf(ctx);
    const actor = { type: "user" as const, id: ctx.user.id };
    const full = async () =>
      ((await (await page(ctx, "/memories")).json()) as { full: boolean }).full;
    // One note and one slot so far.
    await db.insert(packagePersistence).values(
      Array.from({ length: MAX_MEMORIES_PER_SCOPE - 2 }, (_, i) => ({
        packageId,
        spaceId: scope.spaceId,
        orgId: ctx.orgId,
        actorType: "user" as const,
        actorId: ctx.user.id,
        content: `note ${i}`,
        runId,
      })),
    );
    expect(await full()).toBe(false);
    expect(await addMemory(packageId, scope.spaceId, ctx.orgId, actor, "last", runId)).toBeNumber();
    expect(await full()).toBe(true);
    expect(await addMemory(packageId, scope.spaceId, ctx.orgId, actor, "more", runId)).toBeNull();
  });

  it("reaches no memory of another person's assistant, whatever id is sent", async () => {
    const colleague = await memberContext(ctx, "admin");
    await remembered(colleague);
    await assistantOf(ctx);
    const [theirs] = await memories(colleague);
    const path = `/memories/${theirs!.id}`;
    expect((await page(ctx, path, { method: "PATCH", body: { content: "x" } })).status).toBe(404);
    expect((await page(ctx, path, { method: "DELETE" })).status).toBe(404);
    expect((await page(ctx, "/memories", { method: "DELETE" })).status).toBe(204);
    expect(await memories(colleague)).toHaveLength(2);
  });

  it("holds a corrected note to the length its own tool takes", async () => {
    await remembered(ctx);
    const [note] = await memories(ctx);
    const res = await page(ctx, `/memories/${note!.id}`, {
      method: "PATCH",
      body: { content: "x".repeat(2001) },
    });
    expect(res.status).toBe(400);
  });

  it("is erased, and the role with it, by a move to a team space", async () => {
    const { packageId } = await remembered(ctx);
    const { scope } = await assistantOf(ctx);
    const moved = await app.request(`/api/packages/${packageId}/home`, {
      method: "PUT",
      headers: { ...authHeaders(ctx), "X-Space-Id": scope.spaceId, ...json },
      body: JSON.stringify({ home_space_id: ctx.defaultSpaceId }),
    });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect(await findAssistant(ctx.orgId, ctx.user.id)).toBeNull();
    expect(await db.select().from(packagePersistence)).toHaveLength(0);
    // It is an ordinary agent now, which the team shares like any other.
    expect((await assistantOf(ctx)).packageId).not.toBe(packageId);
  });

  it("is erased when its space becomes a team's, its owner gone", async () => {
    const member = await memberContext(ctx, "member");
    const { packageId } = await remembered(member);
    const [space] = await db.select().from(spaces).where(eq(spaces.assistantPackageId, packageId));
    await db.update(spaces).set({ orphanedAt: new Date() }).where(eq(spaces.id, space!.id));
    await convertPersonalSpaceToTeam(ctx.orgId, space!.id, "Former colleague");
    const [converted] = await db.select().from(spaces).where(eq(spaces.id, space!.id));
    expect(converted!.assistantPackageId).toBeNull();
    expect(await db.select().from(packagePersistence)).toHaveLength(0);
  });
});

describe("the launch of an assistant", () => {
  const launch = (packageId: string, headers: Record<string, string>, query = "") =>
    app.request(`/api/agents/${packageId}/run${query}`, {
      method: "POST",
      headers: { ...headers, ...json },
      body: JSON.stringify({ input: { request: "Sum up my day" } }),
    });

  it("runs as saved, no version ever published, for its owner who writes no agent", async () => {
    await seedDefaultOrgModel(ctx);
    const operator = await memberContext(ctx, "member", "operator");
    const { packageId, scope } = await assistantOf(operator);
    const res = await launch(packageId, {
      ...authHeaders(operator),
      "X-Space-Id": scope.spaceId,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toMatchObject({ version_ref: "draft" });
    await waitForRunPipelineSettled();
    const [run] = await db.select().from(runs);
    // Kept on the row: its runs stay private once the assistant is gone.
    expect(run).toMatchObject({ packageId, ofAssistant: true, userId: operator.user.id });
  });

  it("does not mark the run of an ordinary agent", async () => {
    await seedDefaultOrgModel(ctx);
    await seedAgent({ id: "@acme/ordinary", orgId: ctx.orgId, createdBy: ctx.user.id });
    await seedSpacePackage(ctx.defaultSpaceId, "@acme/ordinary");
    const res = await launch("@acme/ordinary", authHeaders(ctx), "?version=draft");
    expect(res.status, await res.clone().text()).toBe(201);
    await waitForRunPipelineSettled();
    expect((await db.select().from(runs))[0]).toMatchObject({ ofAssistant: false });
  });

  it("takes no version, and says to duplicate it", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
    for (const query of ["?version=published", "?version=1.0.0"]) {
      expect(await refusal(await launch(packageId, headers, query))).toBe(
        "409 assistant_has_no_version",
      );
    }
  });

  it("is refused to a run and to a conversation, and is not among the agents they are shown", async () => {
    await seedDefaultOrgModel(ctx);
    const { packageId, scope } = await assistantOf(ctx);
    const run = await seedRun({
      packageId,
      orgId: ctx.orgId,
      spaceId: scope.spaceId,
      userId: ctx.user.id,
    });
    const listed = async (as: Record<string, string>) =>
      (await app.request("/api/agents", { headers: as })).text();
    for (const headers of [
      await runHeaders(ctx, run.id, scope.spaceId),
      chatHeaders(ctx, await conversation(), scope.spaceId),
    ]) {
      expect(await refusal(await launch(packageId, headers))).toBe(
        "409 assistant_not_launchable_here",
      );
      expect(await listed(headers)).not.toContain(packageId);
    }
    // The person's own dashboard lists it.
    expect(await listed({ ...authHeaders(ctx), "X-Space-Id": scope.spaceId })).toContain(packageId);
  });

  it("is refused to a request served for a run or a message, whatever credential it holds", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const res = await app.request(
      `/api/agents/${packageId}/run`,
      {
        method: "POST",
        headers: {
          ...(await mcpInstanceDispatchHeaders(app, ctx)),
          "X-Space-Id": scope.spaceId,
          ...json,
        },
        body: JSON.stringify({ input: { request: "Sum up my day" } }),
      },
      dispatchEnv({ origin: { runId: "run_calling", toolCallId: null } }),
    );
    expect(await refusal(res)).toBe("409 assistant_not_launchable_here");
  });

  it("has no remote runner, its owner's dashboard included; an ordinary agent has", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const remote = (id: string, spaceId: string) =>
      app.request("/api/runs/remote", {
        method: "POST",
        headers: {
          ...authHeaders(ctx),
          "X-Space-Id": spaceId,
          [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
          ...json,
        },
        body: JSON.stringify({
          spaceId,
          source: { kind: "registry", packageId: id, stage: "draft" },
        }),
      });
    expect(await refusal(await remote(packageId, scope.spaceId))).toBe(
      "409 assistant_not_launchable_here",
    );
    expect(await db.select().from(runs)).toHaveLength(0);

    const manifest = {
      name: "@acme/ordinary",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      display_name: "Ordinary",
    };
    await seedAgent({
      id: "@acme/ordinary",
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: manifest,
    });
    await seedSpacePackage(ctx.defaultSpaceId, "@acme/ordinary");
    const created = await remote("@acme/ordinary", ctx.defaultSpaceId);
    expect(created.status, await created.clone().text()).toBe(201);
  });

  it("is refused to anyone else, as an agent that does not exist", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const colleague = await memberContext(ctx, "owner");
    for (const spaceId of [ctx.defaultSpaceId, scope.spaceId]) {
      const res = await launch(packageId, { ...authHeaders(colleague), "X-Space-Id": spaceId });
      expect([403, 404]).toContain(res.status);
    }
    expect(await db.select().from(runs)).toHaveLength(0);
  });

  it("fires on its schedule with the instructions saved by then, for its owner only", async () => {
    await seedDefaultOrgModel(ctx);
    const { packageId, scope } = await assistantOf(ctx);
    const schedule = await seedSchedule({
      packageId,
      orgId: ctx.orgId,
      spaceId: scope.spaceId,
      userId: ctx.user.id,
      input: { request: "Sum up my day" },
    });
    await triggerScheduledRun(schedule.id);
    await waitForRunPipelineSettled();
    expect(await db.select().from(runs)).toMatchObject([
      { packageId, ofAssistant: true, scheduleId: schedule.id, versionRef: "draft" },
    ]);
  });
});

describe("the memory switch", () => {
  it("is the assistant's row in its space, and off means its notes are kept", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const actor = { type: "user" as const, id: ctx.user.id };
    const run = await seedRun({ packageId, orgId: ctx.orgId, spaceId: scope.spaceId });
    await addMemory(packageId, scope.spaceId, ctx.orgId, actor, "likes tea", run.id);
    expect((await change(ctx, { memory_enabled: false })).status).toBe(200);
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(eq(spacePackages.packageId, packageId));
    expect(row!.memoryEnabled).toBe(false);
    const res = await page(ctx, "/memories");
    expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1);
  });
});
