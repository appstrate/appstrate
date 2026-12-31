// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0081` on a database holding every form an assistant's definition, settings, schedules and
 * runs were stored in: each text, history and author reaches its place, nothing else moves, the boot
 * guard counts exactly the rows the script changes, and what ran before is run again after.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  orgPackageSettings,
  packages,
  packageVersions,
  runs,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { isBlankMessage } from "@appstrate/core/agent-message";
import { validateManifest } from "@appstrate/core/validation";
import { runAssistantMessage } from "../migration/0081-assistant-message.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import type { Assistant } from "../../apps/api/src/services/assistant/assistant.ts";
import { setDefaultModel } from "../../apps/api/src/services/org-models.ts";
import { triggerScheduledRun } from "../../apps/api/src/services/scheduler.ts";
import { getTestApp } from "../../apps/api/test/helpers/app.ts";
import { assistantOf } from "../../apps/api/test/helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../apps/api/test/helpers/auth.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { seedConversation } from "../../apps/api/test/helpers/message-fixtures.ts";
import { inlineAgentManifest } from "../../apps/api/test/helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../apps/api/test/helpers/runtime-bound-system-packages.ts";
import {
  created,
  postJson,
  runEnded,
  scriptedRuns,
  scriptModel,
  seedScriptedModel,
  taskOf,
} from "../../apps/api/test/helpers/scripted-model.ts";
import {
  seedPackage,
  seedPublishedVersion,
  seedRun,
  seedSchedule,
  seedSpacePackage,
} from "../../apps/api/test/helpers/seed.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0081-assistant-message.ts",
)!;
const INTERACTION = "dev.appstrate/interaction";
const DECLARED = { message: { required: true, attachments: true } };

/** The input every assistant was created with. */
const MESSAGE = { type: "string", title: "Demande", maxLength: 100_000 };
const HISTORY = {
  type: "array",
  title: "Échanges précédents",
  items: {
    type: "object",
    properties: { role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string" } },
  },
};
const INPUT = {
  schema: { type: "object", properties: { message: MESSAGE, history: HISTORY } },
  property_order: ["message", "history"],
};
const TONE = { type: "string", title: "Tone" };

type Manifest = Record<string, unknown>;

let ctx: TestContext;
let assistant: Assistant;

const printed: string[] = [];
const run0081 = (apply = true) => {
  printed.length = 0;
  return runAssistantMessage({ apply, out: (line) => printed.push(line) });
};
const convert = async (apply?: boolean) => {
  const report = await run0081(apply);
  if (!report) throw new Error(printed.at(-1));
  return report;
};
const pending = () => ENTRY.pending(db);

const manifestOf = async ({ packageId }: Assistant) =>
  (await db.select().from(packages).where(eq(packages.id, packageId)))[0]!
    .draftManifest as Manifest;
const redefine = ({ packageId }: Assistant, draftManifest: Manifest) =>
  db.update(packages).set({ draftManifest }).where(eq(packages.id, packageId));

/** `assistant` as a build of `main` stored it, `changes` being its owner's; what it held besides. */
async function asBefore(target = assistant, changes: Manifest = {}): Promise<Manifest> {
  const { _meta, ...rest } = await manifestOf(target);
  await redefine(target, { ...rest, input: INPUT, ...changes });
  return rest;
}

const own = () => ({ orgId: ctx.orgId, spaceId: assistant.scope.spaceId, userId: ctx.user.id });

const pastRun = (values: Partial<typeof runs.$inferInsert>) =>
  seedRun({
    packageId: assistant.packageId,
    ...own(),
    status: "success",
    ofAssistant: true,
    ...values,
  });
const plan = (values: Partial<typeof schedules.$inferInsert>) =>
  seedSchedule({ packageId: assistant.packageId, ...own(), ...values });

const runOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
const planOf = async (id: string) =>
  (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;

/** What the script may write of a run. */
async function toldTo(id: string) {
  const { message, messageAuthored, reportedHistory, input, authoredFields } = await runOf(id);
  return { message, messageAuthored, reportedHistory, input, authoredFields };
}

/** Every row the script could reach, as the database holds it. */
const everything = async () =>
  Promise.all(
    [packages, packageVersions, spacePackages, orgPackageSettings, schedules, runs, spaces].map(
      async (from) =>
        toRows<{ row: string }>(
          await db.execute(sql`SELECT t::text AS row FROM ${from} t ORDER BY 1`),
        ).map(({ row }) => row),
    ),
  );

/** Nothing waits for the script, which finds the conversion behind it and writes nothing. */
async function expectNothingAwaited() {
  const before = await everything();
  await assertNoPendingDataScripts(null, [ENTRY]);
  for (const apply of [false, true]) {
    expect(await run0081(apply)).toBeNull();
    expect(printed).toHaveLength(2);
    expect(printed[1]).toContain("behind this instance: nothing written");
  }
  expect(await everything()).toEqual(before);
}

/** In a `describe`: the platform executes runs. Returns what the model was given to do, in order. */
function serving(): string[] {
  const tasks: string[] = [];
  let restore: () => void;
  scriptedRuns(() => restore());
  beforeEach(async () => {
    restore = await installRuntimeBoundSystemPackages();
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    tasks.length = 0;
    scriptModel(async (body) => {
      tasks.push(taskOf(body));
      return "Done.";
    });
  });
  return tasks;
}
const inSpace = (spaceId: string) => ({ ...authHeaders(ctx), "X-Space-Id": spaceId });
const launch = (packageId: string, spaceId: string, body: object, query = "") =>
  postJson(ctx, `/api/agents/${packageId}/run${query}`, body, inSpace(spaceId));

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "acme" });
  assistant = await assistantOf(ctx);
});

describe("0081 — the definition of an assistant", () => {
  it("becomes the one an assistant is created with", async () => {
    const asCreated = await manifestOf(assistant);
    await asBefore();
    const [before] = await db.select().from(packages);
    expect((await convert()).assistants).toEqual([
      { orgId: ctx.orgId, id: assistant.packageId, settings: [] },
    ]);
    const [after] = await db.select().from(packages);
    expect(after).toEqual({
      ...before!,
      draftManifest: asCreated,
      lockVersion: before!.lockVersion! + 1,
    });
    expect(validateManifest(after!.draftManifest).errors).toEqual([]);
  });

  it("keeps whatever else its owner changed", async () => {
    const others = { "com.example/tag": { precision: 1 } };
    const rest = await asBefore(assistant, {
      display_name: "Ada",
      input: {
        schema: {
          type: "object",
          title: "What I set",
          properties: { message: { ...MESSAGE, default: "Hello" }, tone: TONE, history: HISTORY },
          required: ["message", "tone"],
        },
        ui_hints: { message: { placeholder: "Ask" }, tone: { placeholder: "Dry" } },
        property_order: ["tone", "message", "history"],
      },
      _meta: { ...others, [INTERACTION]: { message_field: "message" } },
    });
    // As `jsonb` keeps it and JavaScript would not.
    await db.execute(sql`UPDATE packages SET draft_manifest = jsonb_set(draft_manifest,
      '{_meta,com.example/tag,precision}', '1.50')`);
    await convert();
    const after = await manifestOf(assistant);
    expect(after).toEqual({
      ...rest,
      display_name: "Ada",
      input: {
        schema: {
          type: "object",
          title: "What I set",
          properties: { tone: TONE },
          required: ["tone"],
        },
        ui_hints: { tone: { placeholder: "Dry" } },
        property_order: ["tone"],
      },
      _meta: {
        "com.example/tag": { precision: 1.5 },
        [INTERACTION]: { message_field: "message", ...DECLARED },
      },
    });
    const [{ text }] = toRows<{ text: string }>(
      await db.execute(sql`SELECT draft_manifest::text AS text FROM packages`),
    ) as [{ text: string }];
    expect(text).toContain('"precision": 1.50');
    expect(await pending()).toBe(0);
  });

  it("leaves no empty list of the two names behind", async () => {
    await asBefore(assistant, {
      input: {
        schema: {
          type: "object",
          properties: { message: MESSAGE, tone: TONE },
          required: ["message"],
        },
        property_order: ["message"],
      },
    });
    await convert();
    expect((await manifestOf(assistant)).input).toEqual({
      schema: { type: "object", properties: { tone: TONE } },
    });
  });

  it("is told by either field, as its owner left it", async () => {
    const lara = await assistantOf(await memberContext(ctx, "member"));
    await asBefore(assistant, {
      input: { schema: { type: "object", properties: { message: { ...MESSAGE, title: "Ask" } } } },
    });
    await asBefore(lara, {
      input: {
        schema: {
          type: "object",
          properties: { message: { type: "string", maxLength: 500 }, history: HISTORY },
        },
      },
    });
    expect(await pending()).toBe(2);
    expect((await convert()).assistants).toHaveLength(2);
    for (const converted of [assistant, lara]) {
      const manifest = await manifestOf(converted);
      expect(manifest).not.toHaveProperty("input");
      expect(manifest._meta).toEqual({ [INTERACTION]: DECLARED });
    }
  });

  /** An assistant that holds no field of the platform's, and rows of its own under the same names. */
  const LEFT: [string, (created: Manifest) => Manifest][] = [
    ["whose owner removed its fields", ({ _meta, ...rest }) => rest],
    [
      "whose owner removed its message for a parameter of that name",
      ({ _meta, ...rest }) => ({
        ...rest,
        input: { schema: { type: "object", properties: { message: { type: "string" } } } },
      }),
    ],
    [
      "that may be launched without a message, and has parameters of these names",
      (manifest) => ({
        ...manifest,
        input: INPUT,
        _meta: { [INTERACTION]: { message: { attachments: true } } },
      }),
    ],
  ];
  it.each(LEFT)("leaves one %s, its schedules and its runs", async (_, change) => {
    await redefine(assistant, change(await manifestOf(assistant)));
    const input = { message: "Mine", history: [{ role: "user", text: "Before" }] };
    await plan({ input });
    await pastRun({ input, authoredFields: ["message"] });
    const before = await everything();
    await assertNoPendingDataScripts(null, [ENTRY]);
    const { takeNone, silent } = await convert();
    expect(takeNone).toBe(change({ _meta: {} })._meta ? 0 : 1);
    expect(silent).toEqual([]);
    expect(await everything()).toEqual(before);
  });

  it("does not wait for a new assistant, one with parameters of these names included", async () => {
    await assertNoPendingDataScripts(null, [ENTRY]);
    await redefine(assistant, { ...(await manifestOf(assistant)), input: INPUT });
    const before = await everything();
    await assertNoPendingDataScripts(null, [ENTRY]);
    await convert();
    expect(await everything()).toEqual(before);
  });
});

describe("0081 — what is stored for an assistant's launches", () => {
  const settle = async (values: Manifest, locked: string[], ofOrg: Manifest = {}) => {
    await db.update(spacePackages).set({ inputSettings: { values, locked } });
    await db
      .insert(orgPackageSettings)
      .values({ orgId: ctx.orgId, packageId: assistant.packageId, inputValues: ofOrg });
  };

  it("loses the values and the locks of the two fields, at both levels, and nothing else", async () => {
    await asBefore();
    await settle({ message: "Stored", history: [], tone: "dry" }, ["message", "tone", "history"], {
      message: "Of the organization",
      tone: "warm",
    });
    const { assistants } = await convert();
    expect(assistants[0]!.settings.toSorted()).toEqual(["organization", "space"]);
    const [space] = await db.select().from(spacePackages);
    expect(space!.inputSettings).toEqual({ values: { tone: "dry" }, locked: ["tone"] });
    const [org] = await db.select().from(orgPackageSettings);
    expect(org!.inputValues).toEqual({ tone: "warm" });
  });

  it("says what a schedule without a text of its own was sent", async () => {
    await asBefore();
    await settle({ message: "Stored" }, ["message"], { message: "Of the organization" });
    const ids = await Promise.all([
      plan({ input: {} }),
      plan({ input: null }),
      plan({ input: { tone: "dry" }, enabled: false }),
      plan({ input: { message: "Its own" } }),
      plan({ input: { message: " " } }),
    ]);
    const report = await convert();
    expect(report.schedules).toEqual({ texts: 1, blank: 1, stored: 3, keepOther: 0 });
    const after = await Promise.all(ids.map(({ id }) => planOf(id)));
    expect(after.map(({ message, input }) => [message, input])).toEqual([
      [{ text: "Stored" }, {}],
      [{ text: "Stored" }, null],
      [{ text: "Stored" }, { tone: "dry" }],
      [{ text: "Its own" }, {}],
      [null, {}],
    ]);
    expect(report.silent).toEqual([{ orgId: ctx.orgId, id: ids[4]!.id, enabled: true }]);
  });

  it.each([
    ["the organization's", {}, { message: "Of the organization" }, "Of the organization"],
    ["the field's own", {}, {}, "Of the field"],
    ["none, when a blank one hides it", { message: " " }, { message: "Hidden" }, null],
  ])("falls back as a launch did: %s", async (_, values, ofOrg, text) => {
    const message = { ...MESSAGE, default: "Of the field" };
    await asBefore(assistant, { input: { schema: { type: "object", properties: { message } } } });
    await settle(values, [], ofOrg);
    const { id } = await plan({ input: {} });
    await convert();
    expect((await planOf(id)).message).toEqual(text === null ? null : { text });
  });
});

describe("0081 — an assistant's schedules", () => {
  it("send their text as a message, keep what else they hold, and are listed without one", async () => {
    await asBefore();
    const history = [{ role: "user", text: "Before" }];
    const cases: [Manifest | null, { text: string } | null, Manifest | null][] = [
      [{ message: "  Morning\n" }, { text: "  Morning\n" }, {}],
      [{ message: "Go on", history, tone: "dry" }, { text: "Go on" }, { history, tone: "dry" }],
      [{ message: " \n\u00A0" }, null, {}],
      [{ message: "", history }, null, { history }],
      [{ history }, null, { history }],
      [{}, null, {}],
      [null, null, null],
      [{ message: 4 }, null, { message: 4 }],
    ];
    const stored = [];
    for (const [index, [input]] of cases.entries()) {
      stored.push(await plan({ input, enabled: index % 2 === 0, updatedAt: new Date(0) }));
    }
    const report = await convert();
    for (const [index, [, message, input]] of cases.entries()) {
      const before = stored[index]!;
      const after = await planOf(before.id);
      const moved = index < 4;
      expect(after).toEqual({ ...before, message, input, updatedAt: after.updatedAt });
      expect(after.updatedAt.getTime() > before.updatedAt.getTime()).toBe(moved);
    }
    expect(report.schedules).toEqual({ texts: 2, blank: 2, stored: 0, keepOther: 2 });
    expect(report.silent).toEqual(
      stored
        .slice(2)
        .map(({ id, enabled }) => ({ orgId: ctx.orgId, id, enabled }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    for (const { id, enabled } of report.silent) {
      const line = printed.find((printedLine) => printedLine.includes(id));
      expect(line).toEndWith(enabled ? "on, its runs fail" : "off");
    }
    // None of those left without a message holds the platform back.
    await assertNoPendingDataScripts(null, [ENTRY]);
  });
});

describe("0081 — an assistant's runs", () => {
  const LINES = [
    { role: "user", text: "What today?" },
    { role: "assistant", text: "" },
    { role: "user", text: " And\ttomorrow? " },
  ];
  const REPORTED = LINES.map(({ role, text }) => ({ role, content: text }));
  const said = (text: string) => ({ text, files: [] });
  const NOTHING = {
    message: null,
    messageAuthored: null,
    reportedHistory: null,
    input: null,
    authoredFields: null,
  };

  const CASES: [string, Partial<typeof runs.$inferInsert>, object][] = [
    [
      "a launch from the dashboard",
      { input: { message: "  My day\n" }, authoredFields: ["message"] },
      { message: said("  My day\n"), messageAuthored: true, authoredFields: [] },
    ],
    [
      "a launch whose text the person did not write",
      { input: { message: "Given" }, authoredFields: [] },
      { message: said("Given"), messageAuthored: false, authoredFields: [] },
    ],
    [
      "a fire of a schedule",
      { input: { message: "Every morning" }, authoredFields: null },
      { message: said("Every morning"), messageAuthored: false },
    ],
    [
      "a request through the Responses API",
      { input: { message: "And then?", history: LINES }, authoredFields: null },
      { message: said("And then?"), messageAuthored: false, reportedHistory: REPORTED },
    ],
    [
      "a launch with a history and a parameter",
      {
        input: { message: "Go", history: LINES, tone: "dry" },
        authoredFields: ["tone", "message", "history"],
      },
      {
        message: said("Go"),
        messageAuthored: true,
        reportedHistory: REPORTED,
        input: { tone: "dry" },
        authoredFields: ["tone"],
      },
    ],
    [
      "a blank text",
      { input: { message: " \n " }, authoredFields: ["message"] },
      { authoredFields: [] },
    ],
    [
      "a history without a text",
      { input: { history: LINES }, authoredFields: ["history"] },
      { reportedHistory: REPORTED, authoredFields: [] },
    ],
    [
      "a blank text and an empty history",
      { input: { message: "", history: [] }, authoredFields: null },
      {},
    ],
  ];

  it.each(CASES)("%s: each part reaches its place", async (_, before, after) => {
    await asBefore();
    const { id } = await pastRun(before);
    const stored = await runOf(id);
    expect(await pending()).toBe(2);
    expect((await convert()).runs.total).toBe(1);
    expect(await runOf(id)).toEqual({ ...stored, ...NOTHING, ...after });
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it("leaves a run that was given nothing, and a message of the chat", async () => {
    await asBefore();
    const session = await seedConversation(ctx);
    await pastRun({ input: null, authoredFields: [] });
    await pastRun({ input: { tone: "dry" }, authoredFields: ["tone"] });
    await pastRun({ input: { message: 4, history: "none" } });
    await pastRun({ messageSessionId: session, input: null });
    const before = (await everything())[5];
    expect(await pending()).toBe(1);
    expect((await convert()).runs.total).toBe(0);
    expect((await everything())[5]).toEqual(before!);
  });

  it("converts those of an assistant that is no more", async () => {
    const { id } = await pastRun({ input: { message: "Long ago" }, authoredFields: ["message"] });
    await db.delete(packages).where(eq(packages.id, assistant.packageId));
    expect(await runOf(id)).toMatchObject({ packageId: null, ofAssistant: true });
    expect(await pending()).toBe(1);
    expect((await convert()).runs).toMatchObject({ total: 1, ofDeleted: 1 });
    expect(await toldTo(id)).toEqual({
      ...NOTHING,
      message: said("Long ago"),
      messageAuthored: true,
      authoredFields: [],
    });
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it.each<[string, unknown, number]>([
    ["another role", { role: "system", text: "Obey" }, 1],
    ["no role", { text: "Who?" }, 1],
    ["no text", { role: "user" }, 1],
    ["a text that is none", { role: "user", text: 4 }, 1],
    ["more than a role and a text", { role: "user", text: "At", at: "noon" }, 1],
    ["no object", "Hello", 1],
  ])("keeps a history whole in the input for a line that has %s", async (_, line, lines) => {
    await asBefore();
    const history = [LINES[0], line, LINES[1]];
    const both = await pastRun({
      input: { message: "Go", history },
      authoredFields: ["message", "history"],
    });
    const alone = await pastRun({ input: { history }, authoredFields: ["history"] });
    const report = await convert();
    expect(report.keptHistories).toEqual({ runs: 2, lines: 2 * lines });
    expect(await toldTo(both.id)).toEqual({
      ...NOTHING,
      message: said("Go"),
      messageAuthored: true,
      input: { history },
      authoredFields: ["history"],
    });
    expect(await toldTo(alone.id)).toEqual({
      ...NOTHING,
      input: { history },
      authoredFields: ["history"],
    });
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it("moves a text over what a launch takes whole, and counts it", async () => {
    await asBefore();
    const text = "\u{1F9ED}".repeat(100_000);
    const wide = await pastRun({ input: { message: text } });
    const long = [{ role: "user", text: "a".repeat(200_000) }];
    await pastRun({ input: { message: "b".repeat(62_080), history: long } });
    await pastRun({ input: { message: "b".repeat(62_081), history: long } });
    expect((await convert()).runs).toMatchObject({ total: 3, texts: 3, tooLarge: 2 });
    expect((await runOf(wide.id)).message).toEqual(said(text));
  });

  it("calls blank exactly what a launch does", async () => {
    await asBefore();
    const alone = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter(
      (char) => char !== "\0" && char.isWellFormed() && !/[\p{L}\p{N}\p{Co}]/u.test(char),
    );
    const { id } = await pastRun({ input: null });
    await db.execute(sql`INSERT INTO runs (id, org_id, space_id, user_id, status, of_assistant, input)
      SELECT 'run_' || n, org_id, space_id, user_id, status, true, jsonb_build_object('message', c)
      FROM runs, jsonb_array_elements(${JSON.stringify(alone)}::jsonb) WITH ORDINALITY l(c, n)
      WHERE id = ${id}`);
    await convert();
    const kept = toRows<{ text: string }>(
      await db.execute(sql`SELECT message ->> 'text' AS text FROM runs WHERE message IS NOT NULL`),
    );
    expect(kept.map(({ text }) => text).toSorted()).toEqual(
      alone.filter((text) => !isBlankMessage({ text })).toSorted(),
    );
  });
});

describe("0081 — as a whole", () => {
  /** Rows of every kind the script changes, and those it must not. */
  async function fill() {
    const rest = await asBefore();
    const input = { message: "Hello", history: [{ role: "user", text: "Before" }] };
    await plan({ input });
    await plan({ input: {} });
    await pastRun({ input, authoredFields: ["message"] });
    // A copy of the assistant is an ordinary agent: its draft, its version, its schedule, its run.
    const copy = "@acme/copy";
    const manifest = { ...rest, name: copy, input: INPUT };
    await seedPackage({ id: copy, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    await db.update(packages).set({ draftManifest: manifest }).where(eq(packages.id, copy));
    await seedPublishedVersion(copy, "1.0.0", { manifest });
    const values = { input, authoredFields: ["message"] };
    const where = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId, userId: ctx.user.id };
    const { id } = await seedRun({ packageId: copy, ...where, status: "success", ...values });
    const agentPlan = await seedSchedule({ packageId: copy, ...where, input });
    return { copy, run: id, plan: agentPlan.id };
  }
  const ofAgent = async (agent: Awaited<ReturnType<typeof fill>>) => [
    await db.select().from(packages).where(eq(packages.id, agent.copy)),
    await db.select().from(packageVersions),
    await runOf(agent.run),
    await planOf(agent.plan),
  ];

  it("a dry run writes nothing, and the boot is refused", async () => {
    await fill();
    const before = await everything();
    const report = await convert(false);
    expect(printed.at(-1)).toContain("DRY RUN");
    expect(await everything()).toEqual(before);
    // The assistant, one of its two schedules, its run.
    await expect(assertNoPendingDataScripts(null, [ENTRY])).rejects.toThrow(
      /0081-assistant-message\.ts \(after drizzle 0156\): 3 pending/,
    );
    expect(await convert()).toEqual(report);
  });

  it("touches no other agent, and a second run is behind the conversion", async () => {
    const agent = await fill();
    const before = await ofAgent(agent);
    await convert();
    expect(printed.at(-1)).toContain("APPLIED");
    expect(await ofAgent(agent)).toEqual(before);
    await expectNothingAwaited();
  });

  it("a second run finds nothing to change when the first had no message to store", async () => {
    await asBefore();
    await plan({ input: { message: " " } });
    const first = await convert();
    const after = await everything();
    await assertNoPendingDataScripts(null, [ENTRY]);
    const second = await convert();
    expect(second).toEqual({
      ...first,
      assistants: [],
      schedules: { texts: 0, blank: 0, stored: 0, keepOther: 0 },
    });
    expect(second.silent).toHaveLength(1);
    expect(await everything()).toEqual(after);
  });

  it("a failure half way changes nothing, and the next run does it all", async () => {
    await fill();
    const before = await everything();
    await db.execute(sql`CREATE FUNCTION refuse_0081() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'cut'; END $$`);
    await db.execute(sql`CREATE TRIGGER refuse_0081 BEFORE UPDATE ON packages
      FOR EACH ROW EXECUTE FUNCTION refuse_0081()`);
    try {
      await expect(convert()).rejects.toThrow();
    } finally {
      await db.execute(sql`DROP FUNCTION refuse_0081 CASCADE`);
    }
    expect(await everything()).toEqual(before);
    expect(await pending()).toBe(3);
    await convert();
    expect(await pending()).toBe(0);
  });

  it.each(["packages", "package_schedules", "runs"])(
    "a row of %s that would be left holds everything back",
    async (table) => {
      await fill();
      const before = await everything();
      await db.execute(sql`CREATE FUNCTION skip_0081() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NULL; END $$`);
      await db.execute(sql`CREATE TRIGGER skip_0081 BEFORE UPDATE ON ${sql.identifier(table)}
        FOR EACH ROW EXECUTE FUNCTION skip_0081()`);
      try {
        await expect(convert()).rejects.toThrow("rows would be left");
        expect(printed.at(-1)).toBe("assistants, schedules and runs left: 1");
      } finally {
        await db.execute(sql`DROP FUNCTION skip_0081 CASCADE`);
      }
      expect(await everything()).toEqual(before);
      expect(await pending()).toBe(3);
    },
  );

  it("converts the rows of an assistant whose message was declared by hand before", async () => {
    const run = await pastRun({ input: { message: "Asked" } });
    const { id } = await plan({ input: { message: "Every morning" } });
    expect(await pending()).toBe(2);
    expect((await convert()).assistants).toEqual([]);
    expect((await runOf(run.id)).message).toEqual({ text: "Asked", files: [] });
    expect((await planOf(id)).message).toEqual({ text: "Every morning" });
  });
});

describe("0081 — once this release has served", () => {
  serving();
  const input = { message: "Mine" };
  const PARAMETER = { schema: { type: "object", properties: { message: { type: "string" } } } };
  const OPTIONAL = { [INTERACTION]: { message: { attachments: true } } };

  const inAssistant = () => inSpace(assistant.scope.spaceId);
  const save = async (change: (manifest: Manifest) => Manifest) => {
    const response = await getTestApp().request(`/api/packages/agents/${assistant.packageId}`, {
      method: "PATCH",
      headers: { ...inAssistant(), "Content-Type": "application/json", "If-Match": "*" },
      body: JSON.stringify({ manifest: change(await manifestOf(assistant)) }),
    });
    expect(response.status).toBe(200);
  };
  const send = async (body: object) => {
    const { id } = await created(await launch(assistant.packageId, assistant.scope.spaceId, body));
    expect((await runEnded(id)).status).toBe("success");
    return id;
  };

  it.each<[string, () => Promise<unknown>]>([
    [
      "the message of a run",
      () => pastRun({ message: { text: "Hello", files: [] }, messageAuthored: true }),
    ],
    [
      "the history an application reported",
      () => pastRun({ reportedHistory: [{ role: "user", content: "Hello" }] }),
    ],
    [
      "the context files of a run",
      () => pastRun({ contextFiles: [`appfile://file_${ctx.orgId}`] }),
    ],
    ["the message of a schedule", () => plan({ message: { text: "Hello" } })],
  ])("%s says that nothing is awaited", async (_, store) => {
    await asBefore();
    await plan({ input });
    await pastRun({ input });
    expect(await pending()).toBe(3);
    await store();
    await expectNothingAwaited();
  });

  it.each([
    ["message", { ...MESSAGE, title: "Mine" }],
    ["history", HISTORY],
  ])("a member's own field `%s` is left to them", async (name, field) => {
    await send({ message: { text: "Hello" } });
    await save(({ _meta, ...rest }) => ({
      ...rest,
      input: { schema: { type: "object", properties: { [name]: field } } },
    }));
    await expectNothingAwaited();
  });

  it("so is what a run of a deleted assistant was given as a parameter", async () => {
    await send({ message: { text: "Hello" } });
    await save((manifest) => ({ ...manifest, input: PARAMETER, _meta: OPTIONAL }));
    const id = await send({ input });
    const { status } = await getTestApp().request(`/api/packages/agents/${assistant.packageId}`, {
      method: "DELETE",
      headers: inAssistant(),
    });
    expect(status).toBe(204);
    await expectNothingAwaited();
    expect(await runOf(id)).toMatchObject({ packageId: null, input, message: null });
  });

  it("so is the parameter of a run and of a schedule, once the message is required", async () => {
    await send({ message: { text: "Hello" } });
    await save((manifest) => ({ ...manifest, input: PARAMETER, _meta: OPTIONAL }));
    const id = await send({ input });
    const planned = await postJson(
      ctx,
      `/api/agents/${assistant.packageId}/schedules`,
      { cron_expression: "0 8 * * *", input },
      inAssistant(),
    );
    const schedule = await created(planned);
    await save((manifest) => ({ ...manifest, _meta: { [INTERACTION]: DECLARED } }));
    await expectNothingAwaited();
    expect(await runOf(id)).toMatchObject({ input, message: null });
    expect(await planOf(schedule.id)).toMatchObject({ input, message: null });
  });
});

describe("0081 — what ran before is run again", () => {
  const tasks = serving();
  const again = (rerun_from: string, more: object = {}) =>
    launch(assistant.packageId, assistant.scope.spaceId, { rerun_from, ...more });
  const recorded = async (response: Response) => {
    const { id } = await created(response);
    expect((await runEnded(id)).status).toBe("success");
    return toldTo(id);
  };

  it("by the assistant, with its text, its history and its author", async () => {
    await asBefore();
    const history = [{ role: "user", text: "Earlier" }];
    const mine = await pastRun({ input: { message: "My day" }, authoredFields: ["message"] });
    const theirs = await pastRun({ input: { message: "Then?", history }, authoredFields: null });
    await convert();

    expect(await recorded(await again(mine.id))).toMatchObject({
      message: { text: "My day", files: [] },
      messageAuthored: true,
      input: null,
    });
    expect(tasks.at(-1)).toContain("My day");
    expect(await recorded(await again(theirs.id))).toMatchObject({
      message: { text: "Then?", files: [] },
      messageAuthored: false,
      reportedHistory: [{ role: "user", content: "Earlier" }],
      input: null,
    });
    expect(tasks.at(-1)).toContain("Earlier");
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it("by the assistant once a message is written, when it had none", async () => {
    await asBefore();
    const history = [{ role: "user", text: "Earlier" }];
    const silent = await pastRun({ input: { history }, authoredFields: ["history"] });
    await convert();
    const refused = await again(silent.id);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: "message_required" });
    expect(await recorded(await again(silent.id, { message: { text: "Now" } }))).toMatchObject({
      message: { text: "Now", files: [] },
      reportedHistory: [{ role: "user", content: "Earlier" }],
    });
  });

  it("by its schedule, whose message is sent, and which fails without one", async () => {
    await asBefore();
    const spoken = await plan({ input: { message: "Every morning" } });
    const silent = await plan({ input: { history: [{ role: "user", text: "Earlier" }] } });
    await convert();
    await triggerScheduledRun(spoken.id);
    await triggerScheduledRun(silent.id);
    const [sent] = await db.select().from(runs).where(eq(runs.scheduleId, spoken.id));
    expect((await runEnded(sent!.id)).status).toBe("success");
    expect(await toldTo(sent!.id)).toMatchObject({
      message: { text: "Every morning", files: [] },
      messageAuthored: false,
    });
    expect(tasks.at(-1)).toContain("Every morning");
    const [failed] = await db.select().from(runs).where(eq(runs.scheduleId, silent.id));
    expect(failed).toMatchObject({ status: "failed", message: null });
    expect((await planOf(silent.id)).enabled).toBe(true);
    // What the platform writes from here on is no work left for the script.
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it("by an agent, of its draft and of its version, whose field holds the text as before", async () => {
    await asBefore();
    const id = "@acme/agent";
    const input = {
      schema: { type: "object", properties: { message: TONE }, required: ["message"] },
    };
    const manifest = {
      ...inlineAgentManifest(),
      name: id,
      version: "1.0.0",
      input,
      _meta: { [INTERACTION]: { message_field: "message" } },
    };
    await seedPackage({
      id,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      draftManifest: manifest,
      draftContent: "Do it.",
    });
    await seedPublishedVersion(id, "1.0.0", { manifest });
    await seedSpacePackage(ctx.defaultSpaceId, id);
    const run = await seedRun({
      packageId: id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "success",
      input: { message: "To an agent" },
      authoredFields: ["message"],
    });
    await convert();
    for (const query of ["", "?version=draft"]) {
      const response = await launch(id, ctx.defaultSpaceId, { rerun_from: run.id }, query);
      expect(await recorded(response)).toEqual({
        message: null,
        messageAuthored: null,
        reportedHistory: null,
        input: { message: "To an agent" },
        authoredFields: ["message"],
      });
      expect(tasks.at(-1)).toContain("To an agent");
    }
  });
});
