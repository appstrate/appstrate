// SPDX-License-Identifier: Apache-2.0

/**
 * The memory tools of `@appstrate/platform` as an agent changes its notes, as a person's assistant
 * has them (its owner's memory alone), and once the memory is switched off; and `propose_settings`,
 * served to an assistant and answered with a card in a conversation only.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import {
  assistantProposals,
  chatSessions,
  packagePersistence,
  spacePackages,
} from "@appstrate/db/schema";
import { APPSTRATE_TOOL_NAMES } from "@appstrate/core/integration";
import { actorInsert, type Actor } from "../../../src/lib/actor.ts";
import { MEMORY_TOOL_NAMES, withoutMemoryTools } from "../../../src/services/agent-memory.ts";
import { buildRunTools, type RunToolsRun } from "../../../src/services/run-tools-mcp.ts";
import {
  addMemory,
  MAX_MEMORIES_PER_SCOPE,
} from "../../../src/services/state/package-persistence.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedAgent, seedRun, seedSpacePackage } from "../../helpers/seed.ts";

const AGENT = "@acme/helper";
let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  await seedAgent({ id: AGENT, orgId: ctx.orgId, createdBy: ctx.user.id });
  await seedSpacePackage(ctx.defaultSpaceId, AGENT);
});

const me = (): Actor => ({ type: "user", id: ctx.user.id });

async function runOf(packageId = AGENT, actor = me(), spaceId = ctx.defaultSpaceId) {
  const row = await seedRun({ packageId, orgId: ctx.orgId, spaceId, ...actorInsert(actor) });
  return { ...row, packageId, ofAssistant: packageId !== AGENT } satisfies RunToolsRun;
}

async function assistantRun(messageSessionId: string | null = null) {
  const { packageId, scope } = await assistantOf(ctx);
  return { ...(await runOf(packageId, me(), scope.spaceId)), messageSessionId };
}

const toolsOf = (run: RunToolsRun) => buildRunTools(run, { hosted: true });
const named = (run: RunToolsRun, name: string) =>
  toolsOf(run).find(({ descriptor }) => descriptor.name === name)!;

async function call(run: RunToolsRun, name: string, args: Record<string, unknown>) {
  const result = await named(run, name).handler(args, {
    signal: new AbortController().signal,
  } as Parameters<ReturnType<typeof named>["handler"]>[1]);
  const [first] = result.content;
  return {
    failed: result.isError === true,
    text: first?.type === "text" ? first.text : "",
  };
}

const notes = () => db.select().from(packagePersistence).orderBy(packagePersistence.id);

describe("`edit_note`", () => {
  it("replaces and deletes a note by the id `recall_memory` gives", async () => {
    const run = await runOf();
    await call(run, "note", { content: "likes tea" });
    const { memories } = JSON.parse((await call(run, "recall_memory", {})).text) as {
      memories: { id: number; content: string }[];
    };
    const { id } = memories[0]!;
    const later = await runOf();
    expect(await call(later, "edit_note", { id, content: "likes coffee" })).toMatchObject({
      failed: false,
    });
    // What the person reads says which run wrote the note as it stands.
    expect(await notes()).toMatchObject([{ id, content: "likes coffee", runId: later.id }]);
    expect(await call(later, "edit_note", { id, delete: true })).toMatchObject({ failed: false });
    expect(await notes()).toHaveLength(0);
  });

  it("deletes a pinned slot by its key", async () => {
    const run = await runOf();
    await call(run, "pin", { key: "goals", content: "ship" });
    expect(await call(run, "edit_note", { key: "goals", delete: true })).toMatchObject({
      failed: false,
    });
    expect(await notes()).toHaveLength(0);
  });

  it("changes nothing of another person's, nor of what every actor shares", async () => {
    const colleague = await memberContext(ctx, "member");
    const theirs = await runOf(AGENT, { type: "user", id: colleague.user.id });
    await call(theirs, "note", { content: "theirs" });
    await call(theirs, "note", { content: "everyone's", scope: "shared" });
    const run = await runOf();
    for (const { id } of await notes()) {
      for (const change of [{ content: "mine now" }, { delete: true }]) {
        const answer = await call(run, "edit_note", { id, ...change });
        expect(answer).toMatchObject({ failed: true });
        expect(answer.text).toContain("recall_memory");
      }
    }
    expect((await notes()).map(({ content }) => content)).toEqual(["theirs", "everyone's"]);
  });

  it("refuses a call that says neither or both of what to do", async () => {
    const run = await runOf();
    for (const args of [
      {},
      { id: 1 },
      { id: 1, key: "goals", delete: true },
      { id: 1, content: "x", delete: true },
      { key: "goals", content: "x" },
    ]) {
      expect((await call(run, "edit_note", args)).failed).toBe(true);
    }
  });

  it("makes room in a full memory, as the refusal of `note` says to", async () => {
    const run = await runOf();
    for (let i = 0; i < MAX_MEMORIES_PER_SCOPE; i++) {
      await addMemory(AGENT, ctx.defaultSpaceId, ctx.orgId, me(), `fact ${i}`, run.id);
    }
    const full = await call(run, "note", { content: "one more" });
    expect(full.failed).toBe(true);
    expect(full.text).toContain("not saved");
    // The whole memory, in the one call the refusal asks for.
    const limit = Number(/`limit: (\d+)`/.exec(full.text)?.[1]);
    const recalled = JSON.parse((await call(run, "recall_memory", { limit })).text) as {
      memories: unknown[];
    };
    expect(recalled.memories).toHaveLength(MAX_MEMORIES_PER_SCOPE);
    expect(full.text).toContain("edit_note");
    const [first] = await notes();
    await call(run, "edit_note", { id: first!.id, delete: true });
    expect((await call(run, "note", { content: "one more" })).failed).toBe(false);
    expect(await notes()).toHaveLength(MAX_MEMORIES_PER_SCOPE);
  });

  it("sends a full shared memory to a person, no tool of a run changing it", async () => {
    const run = await runOf();
    for (let i = 0; i < MAX_MEMORIES_PER_SCOPE; i++) {
      await addMemory(
        AGENT,
        ctx.defaultSpaceId,
        ctx.orgId,
        { type: "shared" },
        `fact ${i}`,
        run.id,
      );
    }
    const full = await call(run, "note", { content: "one more", scope: "shared" });
    expect(full.failed).toBe(true);
    expect(full.text).toContain("Only a person can make room");
    expect(full.text).not.toContain("edit_note");
    // What it offers instead.
    expect((await call(run, "note", { content: "one more" })).failed).toBe(false);
  });
});

describe("the memory of a person's assistant", () => {
  it("offers neither a shared note nor a checkpoint, and refuses them", async () => {
    const run = await assistantRun();
    for (const name of ["note", "pin"]) {
      const { inputSchema, description } = named(run, name).descriptor;
      expect(Object.keys(inputSchema.properties ?? {})).not.toContain("scope");
      expect(JSON.stringify([inputSchema, description])).not.toMatch(/shared|checkpoint/);
    }
    expect((await call(run, "note", { content: "x", scope: "shared" })).failed).toBe(true);
    expect((await call(run, "pin", { key: "a", content: "x", scope: "shared" })).failed).toBe(true);
    expect((await call(run, "pin", { key: "checkpoint", content: {} })).failed).toBe(true);
    expect(await notes()).toHaveLength(0);

    expect((await call(run, "note", { content: "likes tea" })).failed).toBe(false);
    const [note] = await notes();
    expect({ type: note!.actorType, id: note!.actorId }).toEqual({ type: "user", id: ctx.user.id });
  });

  it("leaves the tools of an ordinary agent as they were", async () => {
    const { inputSchema } = named(await runOf(), "note").descriptor;
    const contentOf = (of: RunToolsRun) => named(of, "pin").descriptor.inputSchema.properties;
    expect(contentOf(await assistantRun())).toMatchObject({ content: { type: "string" } });
    expect(contentOf(await runOf())!.content).not.toHaveProperty("type");
    expect(Object.keys(inputSchema.properties ?? {})).toEqual(["content", "scope"]);
  });
});

describe("a memory switched off", () => {
  const switchOff = (packageId: string) =>
    db
      .update(spacePackages)
      .set({ memoryEnabled: false })
      .where(eq(spacePackages.packageId, packageId));

  it("refuses every memory tool of a run already going, and writes nothing", async () => {
    const run = await runOf();
    await call(run, "note", { content: "kept" });
    const [kept] = await notes();
    await switchOff(AGENT);
    for (const [name, args] of [
      ["note", { content: "x" }],
      ["pin", { key: "a", content: "x" }],
      ["recall_memory", {}],
      ["edit_note", { id: kept!.id, delete: true }],
    ] as const) {
      expect(await call(run, name, args)).toEqual({
        failed: true,
        text: `${name}: this agent's memory is switched off; nothing was done.`,
      });
    }
    expect(await notes()).toMatchObject([{ content: "kept" }]);
  });

  it("gives a run no memory tool, whether it names its tools or takes them all", () => {
    const platform = { integrationId: "@appstrate/platform" };
    const spec = (more: object) =>
      ({ ...platform, ...more }) as Parameters<typeof withoutMemoryTools>[0][number];
    const [chosen, all, other] = withoutMemoryTools([
      spec({ toolAllowlist: ["log", ...MEMORY_TOOL_NAMES] }),
      spec({}),
      spec({ integrationId: "@acme/crm", toolAllowlist: ["note"] }),
    ]);
    expect(chosen!.toolAllowlist).toEqual(["log"]);
    expect(all!.blockedTools).toEqual([...MEMORY_TOOL_NAMES]);
    // Another integration's tool of the same name is none of ours.
    expect(other!.toolAllowlist).toEqual(["note"]);
  });
});

describe("`propose_settings`", () => {
  const change = {
    changes: [{ kind: "memory", enabled: false }],
    reason: "They asked for it",
  };

  it("is a tool of an assistant's hosted runs alone", async () => {
    const has = (run: RunToolsRun, hosted: boolean) =>
      buildRunTools(run, { hosted }).some(
        ({ descriptor }) => descriptor.name === "propose_settings",
      );
    const own = await assistantRun();
    expect([has(own, true), has(own, false), has(await runOf(), true)]).toEqual([
      true,
      false,
      false,
    ]);
    // Appstrate's own tools have their own source.
    expect(APPSTRATE_TOOL_NAMES as readonly string[]).not.toContain("propose_settings");
  });

  it("stores a card for a message of a conversation, and changes nothing", async () => {
    await db
      .insert(chatSessions)
      .values({ id: "chs_tools", orgId: ctx.orgId, userId: ctx.user.id });
    const run = await assistantRun("chs_tools");
    const answer = await call(run, "propose_settings", change);
    expect(answer.failed, answer.text).toBe(false);
    const [stored] = await db.select().from(assistantProposals);
    expect(stored).toMatchObject({ status: "open", runId: run.id, chatSessionId: "chs_tools" });
    expect(JSON.parse(answer.text)).toMatchObject({ proposal_id: stored!.id, status: "open" });
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(eq(spacePackages.packageId, run.packageId));
    expect(row!.memoryEnabled).toBe(true);
  });

  it("answers, outside a conversation, that the person does it on My assistant", async () => {
    const answer = await call(await assistantRun(), "propose_settings", change);
    expect(answer.failed).toBe(true);
    expect(answer.text).toContain("My assistant");
    expect(await db.select().from(assistantProposals)).toHaveLength(0);
  });

  it("gives the model the refusal of a change, in words it can act on", async () => {
    await db
      .insert(chatSessions)
      .values({ id: "chs_tools", orgId: ctx.orgId, userId: ctx.user.id });
    const answer = await call(await assistantRun("chs_tools"), "propose_settings", {
      changes: [{ kind: "skill", action: "add", id: "@acme/none" }],
      reason: "They asked for it",
    });
    expect(answer).toMatchObject({ failed: true });
    expect(answer.text).toContain("No skill '@acme/none'");
  });
});
