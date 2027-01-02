// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0081` on a database holding every form an assistant's definition, settings, schedules and
 * runs were stored in: each text, history and author reaches its place, nothing else moves, the boot
 * guard counts exactly the rows the script changes and nothing a member saves, and what ran before is
 * run again after.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq, sql, type SQL } from "drizzle-orm";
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
import { assistantOf, storedAgent } from "../../apps/api/test/helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../apps/api/test/helpers/auth.ts";
import { chatOf, useChatScript } from "../../apps/api/test/helpers/chat.ts";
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
const convert = (apply = true) => {
  printed.length = 0;
  return runAssistantMessage({ apply, out: (line) => printed.push(line) });
};
const pending = () => ENTRY.pending(db);

const manifestOf = async ({ packageId }: Assistant) =>
  (await db.select().from(packages).where(eq(packages.id, packageId)))[0]!
    .draftManifest as Manifest;
const redefine = ({ packageId }: Assistant, draftManifest: Manifest, updatedAt?: SQL) =>
  db.update(packages).set({ draftManifest, updatedAt }).where(eq(packages.id, packageId));

/**
 * `target` as a build of `main` created it or, given `changes`, as its owner then saved it. Returns
 * what it held besides.
 */
async function asBefore(target = assistant, changes?: Manifest): Promise<Manifest> {
  const { _meta, ...rest } = await manifestOf(target);
  const saved = changes && sql`${packages.createdAt} + interval '1 millisecond'`;
  await redefine(target, { ...rest, input: INPUT, ...changes }, saved);
  return rest;
}

/** Adds a colleague's assistant as a build of `main` created it: the boot counts the others with it. */
async function addUntouched(): Promise<void> {
  await asBefore(await assistantOf(await memberContext(ctx, "member")));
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
const NOTHING = {
  message: null,
  messageAuthored: null,
  reportedHistory: null,
  input: null,
  authoredFields: null,
};

/** Stores values for the assistant's launches, at the level of its space and of its organization. */
const settle = async (values: Manifest, locked: string[], ofOrg: Manifest = {}) => {
  const { packageId } = assistant;
  await db
    .update(spacePackages)
    .set({ inputSettings: { values, locked } })
    .where(eq(spacePackages.packageId, packageId));
  await db.insert(orgPackageSettings).values({ orgId: ctx.orgId, packageId, inputValues: ofOrg });
};
/** What is left of it, in the same order. */
const settled = async () => {
  const { placements, org } = await storedAgent(assistant.packageId);
  return [placements[0]!.inputSettings, org[0]!.inputValues];
};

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

/** Nothing is in the former form: the boot waits for nothing, and the script changes nothing. */
async function expectNothingLeft() {
  await assertNoPendingDataScripts(null, [ENTRY]);
  const before = await everything();
  const { assistants, schedules, runs } = await convert();
  expect({ assistants, schedules, runs }).toEqual({
    assistants: [],
    schedules: { texts: 0, blank: 0, stored: 0 },
    runs: { total: 0, texts: 0, authored: 0, histories: 0 },
  });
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
/** The owner saves their assistant as `manifest`. */
async function save(manifest: Manifest): Promise<void> {
  const response = await getTestApp().request(`/api/packages/agents/${assistant.packageId}`, {
    method: "PATCH",
    headers: {
      ...inSpace(assistant.scope.spaceId),
      "Content-Type": "application/json",
      "If-Match": "*",
    },
    body: JSON.stringify({ manifest }),
  });
  expect(response.status, await response.text()).toBe(200);
}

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
    await addUntouched();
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
      await db.execute(sql`SELECT draft_manifest::text AS text FROM packages
        WHERE id = ${assistant.packageId}`),
    ) as [{ text: string }];
    expect(text).toContain('"precision": 1.50');
    expect(await pending()).toBe(0);
  });

  it("is told by either field, each assistant by its own", async () => {
    await addUntouched();
    const lara = await assistantOf(await memberContext(ctx, "member"));
    const message = { type: "string", maxLength: 500 };
    await asBefore(assistant, {
      input: { schema: { type: "object", properties: { message: { ...MESSAGE, title: "Ask" } } } },
    });
    await asBefore(lara, {
      input: {
        schema: {
          type: "object",
          properties: { message, history: HISTORY },
          required: ["history"],
        },
        property_order: ["history"],
      },
    });
    expect(await pending()).toBe(3);
    expect((await convert()).assistants).toHaveLength(3);
    expect((await manifestOf(assistant)).input).toBeUndefined();
    expect((await manifestOf(lara)).input).toEqual({
      schema: { type: "object", properties: { message } },
    });
    for (const converted of [assistant, lara]) {
      expect((await manifestOf(converted))._meta).toEqual({ [INTERACTION]: DECLARED });
    }
  });

  /** An assistant that holds no field of the platform's, and rows of its own under the same names. */
  type Counted = { takeNone: number; silent: number };
  const LEFT: [string, (created: Manifest) => Manifest, Counted][] = [
    ["whose owner removed its fields", ({ _meta, ...rest }) => rest, { takeNone: 1, silent: 0 }],
    [
      "whose owner removed its message for a parameter of that name",
      ({ _meta, ...rest }) => ({
        ...rest,
        input: { schema: { type: "object", properties: { message: { type: "string" } } } },
      }),
      { takeNone: 1, silent: 0 },
    ],
    [
      "that may be launched without a message, and has parameters of these names",
      (manifest) => ({
        ...manifest,
        input: INPUT,
        _meta: { [INTERACTION]: { message: { attachments: true } } },
      }),
      { takeNone: 0, silent: 0 },
    ],
    [
      "that requires a message, and has parameters of these names in another form",
      (manifest) => ({
        ...manifest,
        input: {
          schema: { type: "object", properties: { message: TONE, history: { type: "array" } } },
        },
      }),
      { takeNone: 0, silent: 1 },
    ],
  ];
  it.each(LEFT)("leaves one %s, its schedules and its runs", async (_, change, counted) => {
    await redefine(assistant, change(await manifestOf(assistant)));
    const input = { message: "Mine", history: [{ role: "user", text: "Before" }] };
    await plan({ input });
    const { id } = await pastRun({ input, authoredFields: ["message"] });
    await expectNothingLeft();
    await addUntouched();
    const stored = async () => [await storedAgent(assistant.packageId), await runOf(id)];
    const before = await stored();
    expect(await pending()).toBe(1);
    const { takeNone, silent, keptHistories } = await convert();
    expect({ takeNone, silent: silent.length }).toEqual(counted);
    expect(keptHistories).toBe(0);
    expect(await stored()).toEqual(before);
  });

  it("does not wait for a new assistant, one with parameters of these names included", async () => {
    await expectNothingLeft();
    await redefine(assistant, { ...(await manifestOf(assistant)), input: INPUT });
    await expectNothingLeft();
  });
});

describe("0081 — what is stored for an assistant's launches", () => {
  it("loses the values and the locks of the two fields, at both levels, and nothing else", async () => {
    await asBefore();
    await settle({ message: "Stored", history: [], tone: "dry" }, ["message", "tone", "history"], {
      message: "Of the organization",
      tone: "warm",
    });
    const { assistants } = await convert();
    expect(assistants[0]!.settings.toSorted()).toEqual(["organization", "space"]);
    expect(await settled()).toEqual([
      { values: { tone: "dry" }, locked: ["tone"] },
      { tone: "warm" },
    ]);
  });

  it("stays as it is at a level that holds neither field", async () => {
    await asBefore();
    await settle({ tone: "dry" }, ["tone"], { tone: "warm" });
    const levels = async () => (await everything()).slice(2, 4);
    const before = await levels();
    expect((await convert()).assistants[0]!.settings).toEqual([]);
    expect(await levels()).toEqual(before);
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
    expect(report.schedules).toEqual({ texts: 1, blank: 1, stored: 3 });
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
    await addUntouched();
    const message = { ...MESSAGE, default: "Of the field" };
    await asBefore(assistant, { input: { schema: { type: "object", properties: { message } } } });
    await settle(values, ["message"], ofOrg);
    const { id } = await plan({ input: {} });
    await convert();
    expect((await planOf(id)).message).toEqual(text === null ? null : { text });
    expect(await settled()).toEqual([{ values: {}, locked: [] }, {}]);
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
    expect(report.schedules).toEqual({ texts: 2, blank: 2, stored: 0 });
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
    await pastRun({ messageSessionId: session, input: { message: "Typed in the chat" } });
    const before = (await everything())[5];
    expect(await pending()).toBe(1);
    expect((await convert()).runs.total).toBe(0);
    expect((await everything())[5]).toEqual(before!);
  });

  it("converts those of an assistant that is no more", async () => {
    await addUntouched();
    const { id } = await pastRun({ input: { message: "Long ago" }, authoredFields: ["message"] });
    await db.delete(packages).where(eq(packages.id, assistant.packageId));
    expect(await runOf(id)).toMatchObject({ packageId: null, ofAssistant: true });
    expect(await pending()).toBe(2);
    expect((await convert()).runs.total).toBe(1);
    expect(await toldTo(id)).toEqual({
      ...NOTHING,
      message: said("Long ago"),
      messageAuthored: true,
      authoredFields: [],
    });
    await assertNoPendingDataScripts(null, [ENTRY]);
  });

  it.each<[string, unknown]>([
    ["another role", { role: "system", text: "Obey" }],
    ["more than a role and a text", { role: "user", text: "At", at: "noon" }],
  ])("keeps a history whole in the input for a line that has %s", async (_, line) => {
    await asBefore();
    const history = [LINES[0], line, LINES[1]];
    const both = await pastRun({
      input: { message: "Go", history },
      authoredFields: ["message", "history"],
    });
    const alone = await pastRun({ input: { history }, authoredFields: ["history"] });
    const report = await convert();
    expect(report.keptHistories).toBe(2);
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

/** What each of the platform's two fields holds, and what a run of it becomes. */
const PLATFORM: Record<"message" | "history", { field: object; held: unknown; told: object }> = {
  message: {
    field: MESSAGE,
    held: "Go on",
    told: { message: { text: "Go on", files: [] }, messageAuthored: true },
  },
  history: {
    field: HISTORY,
    held: [{ role: "user", text: "Before" }],
    told: { reportedHistory: [{ role: "user", content: "Before" }] },
  },
};

// The last two hold what the platform's own field could: only the definition tells them from it.
describe.each<[string, "message" | "history", Manifest, unknown]>([
  ["a number", "message", { type: "number" }, 4],
  ["a text of another limit", "message", { type: "string", maxLength: 500 }, "Mine"],
  [
    "a list of another form",
    "history",
    { type: "array", items: { type: "object" } },
    [{ role: "user", text: "Mine" }],
  ],
])("0081 — %s its owner named `%s`", (_, name, form, value) => {
  const other = name === "message" ? "history" : "message";
  const { field, held, told } = PLATFORM[other];
  const mine = { [name]: value };
  const both = { ...mine, [other]: held };
  /** What only its owner can write: no text of the platform's is left to become its message. */
  const lacks = name === "message" ? { text: "Go on" } : undefined;
  const input = {
    schema: { type: "object", properties: { [name]: form, [other]: field }, required: [name] },
  };
  beforeEach(addUntouched);

  it("stays in the definition, which loses the platform's other field", async () => {
    const own = { ...form, title: "Mine", default: value };
    const rest = await asBefore(assistant, {
      input: {
        schema: {
          type: "object",
          properties: { [other]: field, [name]: own, tone: TONE },
          required: [other, name],
        },
        ui_hints: { [other]: { placeholder: "Theirs" }, [name]: { placeholder: "Mine" } },
        property_order: [name, other, "tone"],
      },
    });
    expect((await convert()).assistants).toHaveLength(2);
    expect(await manifestOf(assistant)).toEqual({
      ...rest,
      input: {
        schema: {
          type: "object",
          properties: { [name]: own, tone: TONE },
          required: [name],
        },
        ui_hints: { [name]: { placeholder: "Mine" } },
        property_order: [name, "tone"],
      },
      _meta: { [INTERACTION]: DECLARED },
    });
    await expectNothingLeft();
  });

  it("keeps its values, its lock, and what a schedule and a run gave it", async () => {
    await asBefore(assistant, { input });
    await settle(both, [name, other], both);
    const plans = [await plan({ input: mine }), await plan({ input: {} })];
    const past = await pastRun({ input: both, authoredFields: [name, other] });
    const alone = await pastRun({ input: mine, authoredFields: [name] });
    // Both assistants, and the run that holds the platform's field.
    expect(await pending()).toBe(3);
    const { schedules: changed, silent, keptHistories } = await convert();

    expect(await settled()).toEqual([{ values: mine, locked: [name] }, mine]);
    // Its stored value was never a message: only the platform's becomes one.
    const message = lacks ? null : { text: held };
    expect(await Promise.all(plans.map(({ id }) => planOf(id)))).toMatchObject([
      { message, input: mine },
      { message, input: {} },
    ]);
    expect(changed).toEqual({ texts: 0, blank: 0, stored: lacks ? 0 : 2 });
    expect(silent).toHaveLength(lacks ? 2 : 0);
    expect(await toldTo(past.id)).toEqual({
      ...NOTHING,
      ...told,
      input: mine,
      authoredFields: [name],
    });
    expect(await toldTo(alone.id)).toEqual({ ...NOTHING, input: mine, authoredFields: [name] });
    expect(keptHistories).toBe(0);
    await expectNothingLeft();
  });

  describe("launched again", () => {
    const tasks = serving();

    it("is given by the schedule and by the run, once each has a message", async () => {
      await asBefore(assistant, { input });
      const planned = await plan({ input: both });
      const past = await pastRun({ input: both, authoredFields: [name, other] });
      await convert();
      if (lacks) await db.update(schedules).set({ message: lacks });
      await triggerScheduledRun(planned.id);
      const [fired] = await db.select().from(runs).where(eq(runs.scheduleId, planned.id));
      const again = await created(
        await launch(assistant.packageId, assistant.scope.spaceId, {
          rerun_from: past.id,
          message: lacks,
        }),
      );
      for (const id of [fired!.id, again.id]) {
        expect((await runEnded(id)).status).toBe("success");
        expect(await toldTo(id)).toMatchObject({ message: { text: "Go on" }, input: mine });
      }
      expect(tasks).toHaveLength(2);
      await expectNothingLeft();
    });
  });
});

describe("0081 — a field its owner removed", () => {
  it.each(["message", "history"] as const)(
    "`%s`: what is left under it goes too",
    async (removed) => {
      await addUntouched();
      const { [removed]: _, ...properties } = INPUT.schema.properties;
      await asBefore(assistant, { input: { schema: { type: "object", properties } } });
      const both = { message: PLATFORM.message.held, history: PLATFORM.history.held };
      await settle(both, Object.keys(both), both);
      const plans = [await plan({ input: both }), await plan({ input: {} })];
      const past = await pastRun({ input: both, authoredFields: Object.keys(both) });
      expect(await pending()).toBe(4);
      await convert();
      expect(await settled()).toEqual([{ values: {}, locked: [] }, {}]);
      const message = { text: both.message };
      expect(await Promise.all(plans.map(({ id }) => planOf(id)))).toMatchObject([
        { message, input: { history: both.history } },
        { message, input: {} },
      ]);
      expect(await toldTo(past.id)).toEqual({
        ...NOTHING,
        ...PLATFORM.message.told,
        ...PLATFORM.history.told,
        authoredFields: [],
      });
    },
  );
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

  it("touches no other agent, and a second run writes nothing", async () => {
    const agent = await fill();
    const before = await ofAgent(agent);
    await convert();
    expect(printed.at(-1)).toContain("APPLIED");
    expect(await ofAgent(agent)).toEqual(before);
    await expectNothingLeft();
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
});

describe("0081 — what the boot waits for", () => {
  const input = { message: "Mine", history: [{ role: "user", text: "Before" }] };

  it("an assistant nobody saved, and beside it alone those their owners did", async () => {
    await asBefore(assistant, {});
    await plan({ input });
    await pastRun({ input });
    await assertNoPendingDataScripts(null, [ENTRY]);
    await addUntouched();
    await expect(assertNoPendingDataScripts(null, [ENTRY])).rejects.toThrow(/: 4 pending/);
    expect((await convert()).assistants).toHaveLength(2);
    await expectNothingLeft();
  });

  it.each([
    ["`message`", { message: MESSAGE }],
    ["`history`", { history: HISTORY }],
    ["both", INPUT.schema.properties],
  ])("never a field that a member saves in the same form: %s", async (_, properties) => {
    // Beside a colleague's that nobody saved, in the form this release gives.
    await assistantOf(await memberContext(ctx, "member"));
    const { _meta, ...rest } = await manifestOf(assistant);
    await save({ ...rest, input: { schema: { type: "object", properties } } });
    await plan({ input });
    await pastRun({ input });
    await assertNoPendingDataScripts(null, [ENTRY]);
    // Run by hand, the script would convert it, and its dry run names it.
    expect((await convert(false)).assistants.map(({ id }) => id)).toEqual([assistant.packageId]);
  });
});

describe("0081 — by hand, once the release has served", () => {
  const tasks = serving();
  useChatScript();

  it("has the assistants their owners saved take a message outside the chat, refused until then", async () => {
    await asBefore(assistant, {});
    const { id: planned } = await plan({ input: { message: "Every day" } });
    const { id: ran } = await pastRun({ input: { message: "Before" } });
    await assertNoPendingDataScripts(null, [ENTRY]);
    const ask = () =>
      postJson(
        ctx,
        "/api/responses",
        { model: assistant.packageId, input: "Over the API" },
        inSpace(assistant.scope.spaceId),
      );
    const refused = await ask();
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "agent_takes_no_message" } });
    const chat = chatOf(ctx);
    expect((await chat.say(chat.newId(), "In the chat")).status).toBe("success");
    expect(tasks.join()).not.toContain("Over the API");

    expect((await convert()).assistants).toHaveLength(1);
    expect((await planOf(planned)).message).toEqual({ text: "Every day" });
    expect((await runOf(ran)).message).toEqual({ text: "Before", files: [] });
    const taken = await ask();
    expect(taken.status, await taken.text()).toBe(200);
    expect(tasks.join()).toContain("Over the API");
    await expectNothingLeft();
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      "that declares a message",
      async () => save({ ...(await manifestOf(assistant)), input: INPUT }),
    ],
    [
      "saved in the former form, a text stored for it",
      async () => {
        const { _meta, ...rest } = await manifestOf(assistant);
        await save({ ...rest, input: INPUT });
        await settle({ message: "Stored" }, []);
      },
    ],
    ["that is no more", () => db.delete(packages).where(eq(packages.id, assistant.packageId))],
  ])("leaves what was given beside a message to an assistant %s", async (_, change) => {
    const { packageId, scope } = assistant;
    const message = { text: "Said" };
    const inputs = [{ message: "Mine" }, { history: [{ role: "user", text: "Mine" }] }, {}];
    const ran: string[] = [];
    const planned: string[] = [];
    for (const input of inputs) {
      const body = { message, input };
      const { id } = await created(await launch(packageId, scope.spaceId, body));
      await runEnded(id);
      ran.push(id);
      const schedule = { ...body, name: "Daily", cron_expression: "0 3 * * *" };
      const path = `/api/agents/${packageId}/schedules`;
      planned.push((await created(await postJson(ctx, path, schedule, inSpace(scope.spaceId)))).id);
    }
    const stored = async () => [
      await Promise.all(ran.map(runOf)),
      await Promise.all(planned.map(planOf)),
    ];
    for (const rows of await stored()) {
      expect(rows.map((row) => [row.message?.text, row.input ?? {}])).toEqual(
        inputs.map((input) => [message.text, input]),
      );
    }
    await change();
    const before = await stored();
    await convert();
    expect(await stored()).toEqual(before);
  });
});

describe("0081 — what ran before is run again", () => {
  const tasks = serving();
  const again = (rerun_from: string) =>
    launch(assistant.packageId, assistant.scope.spaceId, { rerun_from });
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
