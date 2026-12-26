// SPDX-License-Identifier: Apache-2.0

/** `POST …/fork` on one's own assistant: its draft becomes an ordinary agent, and nothing else goes with it. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions, spacePackages } from "@appstrate/db/schema";
import { isAppstrateToolName, PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { addMemory, upsertPinned } from "../../../src/services/state/package-persistence.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, changeAssistant, chatHeaders, storedAgent } from "../../helpers/assistant.ts";
import { authHeaders, createTestContext, memberContext } from "../../helpers/auth.ts";
import type { TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { mcpInstanceDispatchHeaders } from "../../helpers/mcp.ts";
import { seedAgent, seedRun, seedSchedule } from "../../helpers/seed.ts";

const app = getTestApp();
const COPY = "@acme/weekly-notes";
const INSTRUCTIONS = "Answer in two sentences.";

let ctx: TestContext;
let assistant: Assistant;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  assistant = await assistantOf(ctx);
  await changeAssistant(ctx, { instructions: INSTRUCTIONS });
});

/** Into the organization's default space, unless `headers` name another. */
function fork(
  body: Record<string, unknown> = { name: "weekly-notes" },
  headers: Record<string, string> = authHeaders(ctx),
  id = assistant.packageId,
) {
  return app.request(`/api/packages/${id}/fork`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const problem = async (res: Response) => {
  const { code, param } = (await res.json()) as { code: string; param?: string };
  return { status: res.status, code, ...(param ? { param } : {}) };
};

/** The platform tools `manifest` selects, the only integration it declares. */
function toolsOf(manifest: unknown) {
  const [platform] = parseManifestIntegrations(manifest as Record<string, unknown>);
  expect(platform!.id).toBe(PLATFORM_INTEGRATION_ID);
  return platform!.tools as string[];
}

const stored = async (id: string) => (await storedAgent(id)).pkg[0];

async function addFile(path: string, text: string) {
  const draft = await stored(assistant.packageId);
  const res = await app.request(`/api/packages/agents/${assistant.packageId}`, {
    method: "PATCH",
    headers: {
      ...authHeaders(ctx),
      "X-Space-Id": assistant.scope.spaceId,
      "Content-Type": "application/json",
      "If-Match": `"${draft!.lockVersion}"`,
    },
    body: JSON.stringify({ operations: [{ op: "write", path, text }] }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

describe("duplicating one's own assistant", () => {
  it("copies what it holds now into an ordinary agent of the request's space", async () => {
    await addFile("notes/tone.md", "Plain words.");
    const before = await storedAgent(assistant.packageId);

    const res = await fork();
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toMatchObject({ id: COPY, forked_from: assistant.packageId });

    const copy = await storedAgent(COPY);
    expect(copy.pkg[0]).toMatchObject({
      type: "agent",
      homeSpaceId: ctx.defaultSpaceId,
      forkedFrom: assistant.packageId,
      draftContent: INSTRUCTIONS,
      createdBy: ctx.user.id,
    });
    expect(copy.versions.map(({ version }) => version)).toEqual(["1.0.0"]);
    expect(copy.home).toEqual([]);
    const file = await app.request(
      `/api/packages/${COPY}/files/content?version=1.0.0&path=notes/tone.md`,
      { headers: authHeaders(ctx) },
    );
    expect(await file.text()).toBe("Plain words.");
    expect(await storedAgent(assistant.packageId)).toEqual(before);
  });

  it("is shown under the name asked for, with no description the platform wrote", async () => {
    expect((await fork()).status).toBe(201);
    const copy = await storedAgent(COPY);
    for (const manifest of [copy.pkg[0]!.draftManifest, copy.versions[0]!.manifest]) {
      expect(manifest).toMatchObject({ name: COPY, display_name: "weekly-notes" });
      expect(manifest).not.toHaveProperty("description");
    }
  });

  it("leaves out the tools that act in Appstrate, and keeps the others it selects", async () => {
    const selected = toolsOf((await stored(assistant.packageId))!.draftManifest);
    expect((await fork()).status).toBe(201);
    const copy = await storedAgent(COPY);
    for (const manifest of [copy.pkg[0]!.draftManifest, copy.versions[0]!.manifest]) {
      const kept = toolsOf(manifest);
      expect(kept).toEqual(selected.filter((name) => !isAppstrateToolName(name)));
      expect(kept).toEqual(expect.arrayContaining(["note", "propose_settings", "ask_user"]));
    }
  });

  it("takes neither the memory, the schedules nor the model", async () => {
    const { packageId, scope } = assistant;
    const owner = { type: "user" as const, id: ctx.user.id };
    const run = await seedRun({ packageId, ...scope, userId: ctx.user.id, status: "success" });
    await addMemory(packageId, scope.spaceId, ctx.orgId, owner, "likes short answers", run.id);
    await upsertPinned(packageId, scope.spaceId, ctx.orgId, owner, "projects", "Apollo", run.id);
    await seedSchedule({ packageId, ...scope, userId: ctx.user.id });
    await db
      .update(spacePackages)
      .set({ memoryEnabled: false, generationConfig: { temperature: 0.2 }, runSize: "s" })
      .where(eq(spacePackages.packageId, packageId));

    expect((await fork()).status).toBe(201);
    const copy = await storedAgent(COPY);
    expect([copy.notes, copy.plans, copy.org, copy.pins]).toEqual([[], [], [], []]);
    expect(copy.placements).toHaveLength(1);
    expect(copy.placements[0]).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      enabled: true,
      generationConfig: null,
      runSize: null,
      memoryEnabled: true,
    });
  });

  it("asks for a name, and refuses one already taken", async () => {
    expect(await problem(await fork({}))).toEqual({
      status: 400,
      code: "invalid_request",
      param: "name",
    });
    expect((await fork()).status).toBe(201);
    expect(await problem(await fork())).toEqual({ status: 409, code: "name_collision" });
  });

  it("asks for the right to write agents in the destination", async () => {
    const operator = await memberContext(ctx, "member", "operator");
    const own = await assistantOf(operator);
    const refused = await fork({ name: "copy" }, authHeaders(operator), own.packageId);
    expect(await problem(refused)).toMatchObject({ status: 403 });
    expect(await stored("@acme/copy")).toBeUndefined();
  });

  it("is a 404 for anyone else, an owner of the organization included, and in a role preview", async () => {
    const other = await memberContext(ctx, "owner");
    const colleague = await memberContext(ctx, "member", "admin");
    const preview = `org_role=member; space=${ctx.defaultSpaceId}; role=preset:builder`;
    for (const headers of [
      authHeaders(other),
      authHeaders(colleague),
      { ...authHeaders(ctx), "X-View-As": preview },
    ]) {
      expect(await problem(await fork(undefined, headers))).toEqual({
        status: 404,
        code: "not_found",
      });
    }
    expect(await stored(COPY)).toBeUndefined();
  });

  it("answers an MCP client of its owner, and a message where that reaches the assistant", async () => {
    await db.insert(chatSessions).values({
      id: "chs_copy",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
    });
    const mcp = await mcpInstanceDispatchHeaders(app, ctx);
    const chat = (spaceId: string) => chatHeaders(ctx, "chs_copy", spaceId);
    const doors = [
      { name: "mcp", headers: { ...mcp, "X-Space-Id": ctx.defaultSpaceId }, status: 201 },
      { name: "chat", headers: chat(assistant.scope.spaceId), status: 201 },
      // A message acts in one space at a time: it takes nothing out of the personal one.
      { name: "chat-team", headers: chat(ctx.defaultSpaceId), status: 404 },
    ];
    for (const { name, headers, status } of doors) {
      const res = await fork({ name }, headers);
      expect([name, res.status]).toEqual([name, status]);
      expect((await stored(`@acme/${name}`))?.draftContent).toBe(
        status === 201 ? INSTRUCTIONS : undefined,
      );
    }
  });

  it("changes nothing for any other package of the organization", async () => {
    await seedAgent({
      id: "@acme/ordinary",
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
    });
    for (const body of [{ name: "copy" }, {}]) {
      const res = await fork(body, authHeaders(ctx), "@acme/ordinary");
      expect(res.status).toBe(400);
      expect(((await res.json()) as { detail: string }).detail).toBe(
        "You already own this package",
      );
    }
  });
});
