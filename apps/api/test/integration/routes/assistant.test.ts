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
  notifications,
  organizationMembers,
  organizations,
  packagePersistence,
  packages,
  runs,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { AGENT_INTERACTION_META_KEY, validateManifest } from "@appstrate/core/validation";
import { dispatchEnv } from "../../../src/lib/internal-dispatch.ts";
import {
  ensureAssistant,
  findAssistant,
  type Assistant,
} from "../../../src/services/assistant/assistant.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { getSystemPackages } from "../../../src/services/system-packages.ts";
import {
  addMemory,
  MAX_MEMORIES_PER_SCOPE,
  upsertPinned,
} from "../../../src/services/state/package-persistence.ts";
import { seedActingAgent } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, chatHeaders, runHeaders, writeSkill } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { seedConversation } from "../../helpers/message-fixtures.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { registerTestPlatformApp } from "../../helpers/platform-app.ts";
import {
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import {
  seedAgent,
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedSpace,
  seedSpacePackage,
  seedUpload,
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
  it("selects every tool the platform integration declares", async () => {
    const manifest = await manifestOf(await assistantOf(ctx));
    expect(Object.keys(manifest.dependencies.integrations!)).toEqual([PLATFORM_INTEGRATION_ID]);
    const shipped = getSystemPackages().get(PLATFORM_INTEGRATION_ID)!.manifest as {
      tools_policy: object;
    };
    expect(manifest.integrations_configuration[PLATFORM_INTEGRATION_ID]!.tools.toSorted()).toEqual(
      Object.keys(shipped.tools_policy).sort(),
    );
  });

  it("takes a message, files included, and no parameter", async () => {
    await assistantOf(ctx);
    const manifest = (await savedAgents())[0]!.draftManifest;
    expect(manifest).toMatchObject({
      _meta: { [AGENT_INTERACTION_META_KEY]: { message: { required: true, attachments: true } } },
    });
    expect(manifest).not.toHaveProperty("input");
    expect(validateManifest(manifest).errors).toEqual([]);
  });

  it("is created in an organization that took a scope of the platform's before it was reserved", async () => {
    for (const slug of ["appstrate", "inline"]) {
      const early = await createTestContext({ orgSlug: slug });
      const { sheet } = await open(early);
      expect(sheet.id).toStartWith(`@${slug}-org/assistant-`);
      expect((await open(early)).sheet.id).toBe(sheet.id);
    }
  });

  it("describes it with nothing, which a manifest may leave out", async () => {
    const { packageId } = await assistantOf(ctx);
    const manifest = (await savedAgents())[0]!.draftManifest;
    expect(manifest).not.toHaveProperty("description");
    expect(validateManifest(manifest).errors).toEqual([]);
    const listed = await app.request("/api/library", { headers: orgOnlyHeaders(ctx) });
    const { packages: rows } = (await listed.json()) as { packages: { agent: object[] } };
    expect(rows.agent).toContainEqual(
      expect.objectContaining({ id: packageId, name: "Mon assistant", description: "" }),
    );
  });

  it("creates none for someone who left the organization, or was never in it", async () => {
    const member = await memberContext(ctx, "member");
    await db.delete(organizationMembers).where(eq(organizationMembers.userId, member.user.id));
    expect(await ensureAssistant(ctx.orgId, member.user.id)).toBeNull();
    expect(await savedAgents()).toHaveLength(0);
  });
});

describe("the library", () => {
  interface Row {
    id: string;
    is_assistant: boolean;
    allowed_actions: string[];
    activation: { spaceId: string; activate: string }[];
  }
  async function agentsOf(who: TestContext, headers: Record<string, string> = {}): Promise<Row[]> {
    const res = await app.request("/api/library", {
      headers: { ...orgOnlyHeaders(who), ...headers },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { packages: { agent: Row[] } }).packages.agent;
  }

  it("marks a person's own assistant, which goes nowhere else, and no other agent", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    for (const [id, homeSpaceId] of [
      ["@acme/private", scope.spaceId],
      ["@acme/team", ctx.defaultSpaceId],
    ] as const) {
      await seedPackage({ id, orgId: ctx.orgId, homeSpaceId });
      await seedSpacePackage(homeSpaceId, id);
    }
    const rows = await agentsOf(ctx);
    const row = (id: string) => rows.find((entry) => entry.id === id)!;
    const intoTeam = (id: string) =>
      row(id).activation.find(({ spaceId }) => spaceId === ctx.defaultSpaceId)!.activate;
    expect(row(packageId)).toMatchObject({ is_assistant: true, allowed_actions: [] });
    expect(intoTeam(packageId)).toBe("not_shareable");
    // CONTROL: an agent of the same space, which its owner may share.
    expect(row("@acme/private")).toMatchObject({ is_assistant: false });
    expect(row("@acme/private").allowed_actions).toContain("choose_spaces");
    expect(intoTeam("@acme/private")).toBe("allowed");
    expect(row("@acme/team")).toMatchObject({ is_assistant: false });
  });

  it("lists nobody else's: not to an owner, once the person left either, nor under a preview", async () => {
    const member = await memberContext(ctx, "member");
    const { packageId, scope } = await assistantOf(member);
    const ids = async (who: TestContext, headers?: Record<string, string>) =>
      (await agentsOf(who, headers)).map(({ id }) => id);
    expect(await ids(member)).toContain(packageId);
    expect(await ids(ctx)).not.toContain(packageId);
    await db.update(spaces).set({ orphanedAt: new Date() }).where(eq(spaces.id, scope.spaceId));
    expect(await ids(ctx)).not.toContain(packageId);
    const mine = (await assistantOf(ctx)).packageId;
    expect(await ids(ctx)).toContain(mine);
    expect(await ids(ctx, { "X-View-As": "org_role=member" })).not.toContain(mine);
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

  it("creates one of ten openings at once, homed in the person's own space", async () => {
    // Created first: its own creation would put the ten in turn by itself.
    await ensurePersonalSpaceFor(ctx.orgId, ctx.user.id);
    const opened = await Promise.all(
      Array.from({ length: 10 }, () => page(ctx, "", { method: "POST" })),
    );
    expect(opened.map(({ status }) => status).sort()).toEqual([...Array(9).fill(200), 201]);
    const [agent, ...others] = await savedAgents();
    expect(others).toEqual([]);
    expect(agent!.id).toMatch(/^@acme\/assistant-[0-9a-f]{8}$/);
    const [home] = await db.select().from(spaces).where(eq(spaces.id, agent!.homeSpaceId!));
    expect(home).toMatchObject({ ownerUserId: ctx.user.id, assistantPackageId: agent!.id });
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
    expect((await open(ctx)).sheet.id).not.toBe(sheet.id);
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
      chatHeaders(ctx, await seedConversation(ctx)),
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
    await writeSkill(ctx, "tone", "Write plainly.");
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

  it("adds no skill that is switched off where the person has it, and keeps one it already has", async () => {
    await writeSkill(ctx, "tone", "Write plainly.");
    await writeSkill(ctx, "style", "Write plainly.");
    expect((await change(ctx, { skills: ["@acme/style"] })).status).toBe(200);
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(eq(spacePackages.spaceId, ctx.defaultSpaceId));
    const refused = await change(ctx, { skills: ["@acme/style", "@acme/tone"] });
    expect(((await refused.json()) as { detail: string }).detail).toBe(
      "No skill '@acme/tone' is within the person's reach",
    );
    expect((await change(ctx, { skills: ["@acme/style"] })).status).toBe(200);
  });

  it("keeps the integrations of the assistant when its skills change", async () => {
    await writeSkill(ctx, "tone", "Write plainly.");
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

  it("refuses an id no note can have", async () => {
    await assistantOf(ctx);
    for (const id of ["0", "2147483648", "x"]) {
      expect((await page(ctx, `/memories/${id}`, { method: "DELETE" })).status, id).toBe(400);
    }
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

  it("is read and written by a run its schedule starts, as by any other", async () => {
    await defaultModel.setDefault(ctx.orgId, await seedScriptedModel(ctx.orgId));
    const { packageId } = await remembered(ctx);
    const { scope } = await assistantOf(ctx);
    const schedule = await seedSchedule({
      packageId,
      orgId: ctx.orgId,
      spaceId: scope.spaceId,
      userId: ctx.user.id,
      message: { text: "Sum up my day" },
    });
    const sent: string[] = [];
    const restore = scriptModel(async (body) => {
      sent.push(body);
      if (sent.length > 1) return "Done.";
      return { name: "note", arguments: { content: "works from Quebec" } };
    });
    try {
      await triggerScheduledRun(schedule.id);
      const [run] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      // What is saved, and no version: it has none.
      expect(run).toMatchObject({ packageId, ofAssistant: true, versionRef: "draft" });
      expect((await runEnded(run!.id)).status).toBe("success");
    } finally {
      restore();
    }
    expect(sent[0]).toContain("Apollo");
    expect((await memories(ctx)).map(({ content }) => content).toSorted()).toEqual([
      "Apollo",
      "likes short answers",
      "works from Quebec",
    ]);
  });
});

describe("the launch of an assistant", () => {
  const launch = (
    packageId: string,
    headers: Record<string, string>,
    query = "",
    body: object = { message: { text: "Sum up my day" } },
  ) =>
    app.request(`/api/agents/${packageId}/run${query}`, {
      method: "POST",
      headers: { ...headers, ...json },
      body: JSON.stringify(body),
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

  describe("by a message", () => {
    scriptedRuns();
    const uploadOf = async (who: TestContext, name: string) => {
      const { spaceId } = (await assistantOf(who)).scope;
      return seedUpload({ ...who, defaultSpaceId: spaceId }, { name, text: "Kiwi" });
    };

    it("takes a file of its owner's personal space, and gives it to the model", async () => {
      await defaultModel.setDefault(ctx.orgId, await seedScriptedModel(ctx.orgId));
      const sent: string[] = [];
      scriptModel(async (body) => {
        sent.push(body);
        return "Read.";
      });
      const { packageId, scope } = await assistantOf(ctx);
      const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
      const files = [await uploadOf(ctx, "notes.txt")];
      const res = await launch(packageId, headers, "", { message: { text: "Read it", files } });
      expect(res.status, await res.clone().text()).toBe(201);
      const run = await runEnded(((await res.json()) as { id: string }).id);
      expect(run).toMatchObject({
        status: "success",
        ofAssistant: true,
        input: null,
        message: { text: "Read it", files: [{ name: "notes.txt", mime_type: "text/plain" }] },
      });
      expect(sent[0]).toContain("Read it");
      expect(sent[0]).toContain("notes.txt");
      const { uri } = run.message!.files[0]!;
      const again = await launch(packageId, headers, "", { message: { files: [uri] } });
      expect(again.status, await again.clone().text()).toBe(201);
      await waitForRunPipelineSettled();

      // The same file, sent by a colleague to an assistant of their own.
      const colleague = await memberContext(ctx, "owner");
      const theirs = await assistantOf(colleague);
      const stolen = await launch(
        theirs.packageId,
        { ...authHeaders(colleague), "X-Space-Id": theirs.scope.spaceId },
        "",
        { message: { text: "Read it", files: [uri] } },
      );
      expect(await refusal(stolen)).toBe("404 not_found");
    });

    it("is refused without one, or with an upload that is not its owner's", async () => {
      await seedDefaultOrgModel(ctx);
      const { packageId, scope } = await assistantOf(ctx);
      const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
      const upload = await uploadOf(await memberContext(ctx, "member"), "theirs.txt");
      for (const [body, told] of [
        [{}, "400 message_required"],
        [{ message: { text: " " } }, "400 message_required"],
        [{ message: { text: "Read it", files: [upload] } }, "404 not_found"],
      ] as const) {
        expect(await refusal(await launch(packageId, headers, "", body))).toBe(told);
      }
      expect(await db.$count(runs)).toBe(0);
    });
  });

  describe("the proposal of settings, an assistant's tool", () => {
    let offered: string[];
    scriptedRuns();
    beforeEach(async () => {
      await defaultModel.setDefault(ctx.orgId, await seedScriptedModel(ctx.orgId));
      scriptModel(async (body) => {
        const { tools = [] } = JSON.parse(body) as { tools?: { function: { name: string } }[] };
        offered = tools.map((tool) => tool.function.name.split("__").at(-1)!);
        return "Done.";
      });
    });

    it("beside those of any run, once a schedule starts it: it notifies its owner alone", async () => {
      const operator = await memberContext(ctx, "member", "operator");
      const { packageId, scope } = await assistantOf(operator);
      const names = new Set<string>();
      let told = false;
      scriptModel(async (body) => {
        const { tools = [] } = JSON.parse(body) as { tools?: { function: { name: string } }[] };
        for (const tool of tools) names.add(tool.function.name.split("__").at(-1)!);
        if (told) return "Done.";
        told = true;
        return { name: "notify", arguments: { title: "Invoice", message: "It is paid." } };
      });
      const schedule = await seedSchedule({
        packageId,
        orgId: ctx.orgId,
        spaceId: scope.spaceId,
        userId: operator.user.id,
        message: { text: "Notify me once the invoice is paid" },
      });
      await triggerScheduledRun(schedule.id);
      const [run] = await db.select().from(runs);
      expect((await runEnded(run!.id)).status).toBe("success");
      expect([...names]).toEqual(
        expect.arrayContaining(["propose_settings", "notify", "log", "run_history", "run_context"]),
      );
      // `ctx.user` owns the organization: an unattended run would tell them.
      expect(await db.select().from(notifications)).toMatchObject([
        { type: "agent_message", recipientId: operator.user.id, runId: run!.id },
      ]);
    });

    /** Launches it as saved, to its end; the run tells nothing missing. */
    async function ended(packageId: string, spaceId: string, body?: object) {
      const headers = { ...authHeaders(ctx), "X-Space-Id": spaceId };
      const res = await launch(packageId, headers, "?version=draft", body);
      expect(res.status, await res.clone().text()).toBe(201);
      const run = await runEnded(((await res.json()) as { id: string }).id);
      expect({ status: run.status, error: run.error }).toEqual({ status: "success", error: null });
      expect(run.metadata ?? {}).not.toHaveProperty("unavailable_tools");
      return { offered, ofAssistant: run.ofAssistant };
    }

    it("is an assistant's run's", async () => {
      const { packageId, scope } = await assistantOf(ctx);
      const { offered, ofAssistant } = await ended(packageId, scope.spaceId);
      expect(offered).toContain("propose_settings");
      expect(ofAssistant).toBe(true);
    });

    it("is left out of an ordinary agent's run, named or under every tool", async () => {
      for (const [name, tools] of Object.entries({
        alone: ["propose_settings"],
        beside: ["note", "propose_settings"],
        every: "*" as const,
      })) {
        const id = await seedActingAgent({
          id: `@acme/${name}`,
          orgId: ctx.orgId,
          homeSpaceId: ctx.defaultSpaceId,
          createdBy: ctx.user.id,
          tools,
        });
        const { offered, ofAssistant } = await ended(id, ctx.defaultSpaceId, {});
        expect(offered).not.toContain("propose_settings");
        expect(offered.includes("note")).toBe(name !== "alone");
        expect(ofAssistant).toBe(false);
      }
    });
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
    const listed = async (as: Record<string, string>, path = "/api/agents") => {
      const { data } = (await (await app.request(path, { headers: as })).json()) as {
        data: { id: string; is_assistant: boolean }[];
      };
      return Object.fromEntries(data.map((agent) => [agent.id, agent.is_assistant]));
    };
    for (const headers of [
      await runHeaders(ctx, run.id, scope.spaceId),
      chatHeaders(ctx, await seedConversation(ctx), scope.spaceId),
    ]) {
      expect(await refusal(await launch(packageId, headers))).toBe(
        "409 assistant_not_launchable_here",
      );
      expect(await listed(headers)).not.toHaveProperty(packageId);
    }
    // The person's own dashboard lists it, told apart from their other agents.
    await seedAgent({ id: "@acme/mine", orgId: ctx.orgId, homeSpaceId: scope.spaceId });
    await activatePackage(scope, "@acme/mine");
    for (const mine of [
      await listed({ ...authHeaders(ctx), "X-Space-Id": scope.spaceId }),
      await listed(orgOnlyHeaders(ctx), `/api/orgs/${ctx.orgId}/agents`),
    ])
      expect(mine).toMatchObject({ [packageId]: true, "@acme/mine": false });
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
        body: JSON.stringify({ message: { text: "Sum up my day" } }),
      },
      dispatchEnv({ origin: { runId: "run_calling", toolCallId: null } }),
    );
    expect(await refusal(res)).toBe("409 assistant_not_launchable_here");
  });

  it("has no remote runner, its owner's dashboard included", async () => {
    const { packageId, scope } = await assistantOf(ctx);
    const res = await app.request("/api/runs/remote", {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "X-Space-Id": scope.spaceId,
        [RUNNER_PROTOCOL_HEADER]: RUNNER_PROTOCOL_VERSION,
        ...json,
      },
      body: JSON.stringify({
        spaceId: scope.spaceId,
        source: { kind: "registry", packageId, stage: "draft" },
      }),
    });
    expect(await refusal(res)).toBe("409 assistant_not_launchable_here");
    expect(await db.select().from(runs)).toHaveLength(0);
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
