// SPDX-License-Identifier: Apache-2.0

/**
 * The message a schedule holds beside its parameters: what a write takes, when the two are judged
 * together, and what each fire gives its run.
 */

import { describe, expect, it } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { auditEvents, chatSessions, runs, schedules, spacePackages } from "@appstrate/db/schema";
import type { EnrichedSchedule } from "@appstrate/shared-types";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import {
  declaring,
  scriptedOrg,
  seedAgentOf,
  type Declared,
} from "../../helpers/agent-message-fixtures.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, type TestContext } from "../../helpers/auth.ts";
import { db } from "../../helpers/db.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";
import { created, postJson, scriptModel, taskOf } from "../../helpers/scripted-model.ts";
import { seedPublishedVersion } from "../../helpers/seed.ts";

const app = getTestApp();

const TEXT = { type: "string" };
const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" };
const HELLO = { text: "Hello" };

describe("the message of a schedule", () => {
  let ctx: TestContext;
  scriptedOrg("schedmessage", (each) => (ctx = each));

  /** An agent of the space, published. */
  const seedAgent = (declared: Declared, name?: string) =>
    seedAgentOf(ctx, declaring(declared), name);

  /** The version a schedule that names none fires from now on. */
  const publish = (agent: string, version: string, declared: Declared) =>
    seedPublishedVersion(agent, version, {
      manifest: { ...declaring(declared), name: agent, version, author: "tester" },
    });

  const lock = (agent: string, locked: string[]) =>
    db
      .update(spacePackages)
      .set({ inputSettings: { values: {}, locked } })
      .where(eq(spacePackages.packageId, agent));

  const create = (agent: string, body: Record<string, unknown> = {}) =>
    postJson(ctx, `/api/agents/${agent}/schedules`, { cron_expression: "0 9 * * *", ...body });

  const scheduled = async (agent: string, body: Record<string, unknown> = {}) =>
    created<EnrichedSchedule>(await create(agent, body));

  const patch = (id: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
    app.request(`/api/schedules/${id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  async function patched(id: string, body: Record<string, unknown>): Promise<EnrichedSchedule> {
    const res = await patch(id, body);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as EnrichedSchedule;
  }

  async function read<T>(path: string): Promise<T> {
    const res = await app.request(path, { headers: authHeaders(ctx) });
    expect(res.status, path).toBe(200);
    return (await res.json()) as T;
  }

  const stored = async (id: string) =>
    (await db.select().from(schedules).where(eq(schedules.id, id)))[0]!;

  /** The run the schedule fires, once over. */
  async function fired(id: string) {
    await triggerScheduledRun(id);
    await waitForRunPipelineSettled();
    const [run, ...rest] = await db.select().from(runs).where(eq(runs.scheduleId, id));
    expect(rest).toEqual([]);
    return run!;
  }

  it("is kept as it was written, beside the parameter that bears its name", async () => {
    const agent = await seedAgent({ message: {}, properties: { message: TEXT } });
    const holds = { message: { text: "  Every morning.\n" }, input: { message: "a parameter" } };
    const held = ({ message, input }: EnrichedSchedule) => ({ message, input });
    const schedule = await scheduled(agent, holds);
    expect(held(schedule)).toEqual(holds);
    const ofOrg = `/api/orgs/${ctx.orgId}/schedules`;
    for (const path of [`/api/schedules/${schedule.id}`, `${ofOrg}/${schedule.id}`]) {
      expect(held(await read(path)), path).toEqual(holds);
    }
    for (const path of ["/api/schedules", ofOrg, `/api/agents/${agent}/schedules`]) {
      const { data } = await read<{ data: EnrichedSchedule[] }>(path);
      expect(data.map(held), path).toEqual([holds]);
    }
  });

  it("is none when left out, null or blank, and stays until a patch names it", async () => {
    const agent = await seedAgent({ message: {} });
    for (const message of [undefined, null, { text: " \n" }]) {
      expect((await scheduled(agent, { message })).message).toBeNull();
    }
    for (const cleared of [null, { text: "" }]) {
      const { id } = await scheduled(agent, { message: HELLO });
      expect((await patched(id, { name: "Renamed" })).message).toEqual(HELLO);
      expect((await patched(id, { message: cleared })).message).toBeNull();
      expect((await stored(id)).message).toBeNull();
    }
  });

  it("has what PostgreSQL cannot store replaced", async () => {
    const message = { text: "a\u0000b\uD800" };
    const { id, ...schedule } = await scheduled(await seedAgent({ message: {} }), { message });
    expect(schedule.message).toEqual({ text: "a\uFFFDb\uFFFD" });
    expect((await patched(id, { message })).message).toEqual(schedule.message);
  });

  it("is a text alone, to an agent that takes attachments too", async () => {
    const agent = await seedAgent({ message: { attachments: true } });
    const { id } = await scheduled(agent, { message: HELLO });
    const noFile = "A schedule sends no file: its message is a `text` alone.";
    for (const [message, error] of [
      [
        { text: "Read", files: ["upload://upl_1"] },
        { field: "message.files", message: noFile },
      ],
      [
        { text: "Read", file: "x" },
        { field: "message.file", code: "unknown_field" },
      ],
      [{}, { field: "message.text", code: "required" }],
    ] as const) {
      for (const refused of [await create(agent, { message }), await patch(id, { message })]) {
        expect(await refused.json()).toMatchObject({
          status: 400,
          code: "validation_failed",
          errors: [error],
        });
      }
    }
    expect(await db.$count(schedules)).toBe(1);
    expect((await stored(id)).message).toEqual(HELLO);
  });

  it("opens no schedule to an agent that has a file field", async () => {
    const properties = { document: FILE };
    const agent = await seedAgent({ message: { attachments: true }, properties });
    expect(await (await create(agent, { message: HELLO })).json()).toMatchObject({
      status: 400,
      detail: "Cannot schedule agents with file inputs",
    });
  });

  describe("is judged with the parameters", () => {
    /** Why a write is refused, having written nothing. */
    async function refusal(write: () => Response | Promise<Response>) {
      const before = await db.select().from(schedules);
      const problem = await (await write()).json();
      expect(await db.select().from(schedules)).toEqual(before);
      return problem;
    }

    it("when the schedule is created", async () => {
      const silent = await seedAgent({ properties: { folder: TEXT } }, "silent");
      const needing = await seedAgent(
        { message: { required: true, attachments: true } },
        "needing",
      );
      const both = await seedAgent(
        { message: {}, properties: { customer: TEXT }, required: ["customer"] },
        "both",
      );
      const text = "a".repeat(AGENT_MESSAGE_MAX_BYTES + 1);
      const unsaid = {
        code: "message_required",
        param: "message",
        detail: `Agent '${needing}' needs a message to start.`,
      };
      for (const [agent, body, problem] of [
        [silent, { message: HELLO }, { code: "agent_takes_no_message", param: "message" }],
        [needing, {}, unsaid],
        [needing, { message: { text: " " } }, unsaid],
        [needing, { message: { text } }, { code: "message_too_large", param: "message" }],
        [
          both,
          { message: HELLO },
          { code: "validation_failed", errors: [{ field: "input.customer" }] },
        ],
      ] as const) {
        expect(await refusal(() => create(agent, body))).toMatchObject({ status: 400, ...problem });
      }
      await lock(both, ["customer"]);
      expect(await refusal(() => create(both, { message: HELLO }))).toMatchObject({
        status: 400,
        code: "agent_requires_parameters",
        param: "input",
      });
    });

    it("when either of them moves", async () => {
      const properties = { folder: TEXT };
      const agent = await seedAgent({ message: {}, properties });
      const said = await scheduled(agent, { message: HELLO });
      const unsaid = await scheduled(agent, { input: { folder: "inbox" } });

      await publish(agent, "2.0.0", { message: {}, properties, required: ["folder"] });
      expect(await refusal(() => patch(said.id, { message: { text: "Again" } }))).toMatchObject({
        status: 400,
        code: "validation_failed",
        errors: [{ field: "input.folder" }],
      });
      await patched(said.id, { message: { text: "Again" }, input: { folder: "sent" } });
      await patched(said.id, { message: HELLO });

      await publish(agent, "3.0.0", { message: { required: true }, properties });
      expect(await refusal(() => patch(unsaid.id, { input: { folder: "sent" } }))).toMatchObject({
        status: 400,
        code: "message_required",
      });
      expect(await refusal(() => patch(said.id, { message: null }))).toMatchObject({
        status: 400,
        code: "message_required",
      });
    });

    it("when the version moves", async () => {
      const agent = await seedAgent({ message: {} });
      const { id } = await scheduled(agent, { message: HELLO, version_override: "1.0.0" });
      await publish(agent, "2.0.0", {});
      for (const version_override of ["2.0.0", null]) {
        expect(await refusal(() => patch(id, { version_override }))).toMatchObject({
          status: 400,
          code: "agent_takes_no_message",
        });
      }
      const moved = await patched(id, { version_override: null, message: null });
      expect(moved).toMatchObject({ version_override: null, message: null });
    });

    it("when it is turned back on, and never when it is turned off", async () => {
      const properties = { folder: TEXT };
      const agent = await seedAgent({ message: {}, properties });
      const { id } = await scheduled(agent);
      // Off and on again, as it is.
      await patched(id, { enabled: false });
      await patched(id, { enabled: true });

      await publish(agent, "2.0.0", { message: { required: true }, properties });
      // What it holds is not judged by a write that leaves it alone.
      await patched(id, { name: "Renamed", cron_expression: "0 10 * * *", enabled: true });
      await patched(id, { enabled: false });
      await patched(id, { name: "Renamed again", timezone: "Europe/Paris" });
      const on = { enabled: true };
      expect(await refusal(() => patch(id, on))).toMatchObject({
        status: 400,
        code: "message_required",
        param: "message",
      });
      expect(await patched(id, { ...on, message: HELLO })).toMatchObject({ ...on, message: HELLO });

      await patched(id, { enabled: false });
      await publish(agent, "3.0.0", { message: {}, properties, required: ["folder"] });
      expect(await refusal(() => patch(id, on))).toMatchObject({
        status: 400,
        code: "validation_failed",
        errors: [{ field: "input.folder" }],
      });
    });

    it("without regard to an optional file field its agent gained, when it is only turned back on", async () => {
      const properties = { folder: TEXT };
      const agent = await seedAgent({ message: {}, properties });
      const { id } = await scheduled(agent);
      await publish(agent, "2.0.0", { message: {}, properties: { ...properties, document: FILE } });
      expect(await fired(id)).toMatchObject({ status: "success", versionRef: "2.0.0" });

      await patched(id, { enabled: false });
      const on = { enabled: true };
      for (const written of [
        { message: HELLO },
        { input: { folder: "inbox" } },
        { version_override: "2.0.0" },
      ]) {
        for (const body of [written, { ...written, ...on }]) {
          expect(await refusal(() => patch(id, body)), JSON.stringify(body)).toMatchObject({
            status: 400,
            detail: "Cannot schedule agents with file inputs",
          });
        }
      }
      expect(await patched(id, on)).toMatchObject(on);
    });

    it("as its next run would be, when it is only turned back on", async () => {
      const properties = { folder: TEXT, customer: TEXT, document: FILE };
      const agent = await seedAgent({ properties: { folder: TEXT } });
      const { id } = await scheduled(agent, { input: { folder: "inbox" } });
      await patched(id, { enabled: false });
      /** Why it stays off once `next` is what it fires. */
      const refusedBy = async (version: string, next: Declared) => {
        await publish(agent, version, { properties, ...next });
        return refusal(() => patch(id, { enabled: true }));
      };
      expect(await refusedBy("2.0.0", { message: { required: true } })).toMatchObject({
        status: 400,
        code: "message_required",
      });
      for (const [version, field] of [
        ["3.0.0", "customer"],
        ["4.0.0", "document"],
      ] as const) {
        expect(await refusedBy(version, { required: [field] })).toMatchObject({
          status: 400,
          code: "validation_failed",
          errors: [{ field: `input.${field}` }],
        });
      }
      await lock(agent, ["folder"]);
      expect(await refusedBy("5.0.0", {})).toMatchObject({
        status: 400,
        code: "locked_input_field",
        param: "input.folder",
        detail: expect.stringContaining("remove it from the schedule input"),
      });
    });
  });

  it("is under the version of the schedule and in its audit trail", async () => {
    const agent = await seedAgent({ message: {} });
    const res = await create(agent, { message: HELLO });
    const etag = res.headers.get("ETag")!;
    const { id } = await created<EnrichedSchedule>(res);
    const message = { text: "Goodbye" };
    expect((await patch(id, { message }, { "If-Match": etag })).status).toBe(200);
    expect((await patch(id, { message: null }, { "If-Match": etag })).status).toBe(412);
    await patched(id, { message });
    const trail = await db
      .select({
        action: auditEvents.action,
        before: auditEvents.before,
        after: auditEvents.after,
      })
      .from(auditEvents)
      .where(eq(auditEvents.resourceId, id))
      .orderBy(asc(auditEvents.id));
    expect(trail).toEqual([
      {
        action: "schedule.created",
        before: null,
        after: expect.objectContaining({ message: HELLO }),
      },
      { action: "schedule.updated", before: { message: HELLO }, after: { message } },
    ]);
  });

  describe("at each fire", () => {
    it("is said to the run word for word, which holds it as nobody wrote it from the app", async () => {
      const tasks: string[] = [];
      scriptModel(async (body) => {
        tasks.push(taskOf(body));
        return "Done.";
      });
      const agent = await seedAgent({
        message: { required: true, attachments: true },
        properties: { message: TEXT },
      });
      const text = "  Every morning.\n";
      const input = { message: "a parameter" };
      const run = await fired((await scheduled(agent, { message: { text }, input })).id);
      expect(run).toMatchObject({
        status: "success",
        message: { text, files: [] },
        messageAuthored: false,
        input,
        originChatSessionId: null,
        messageSessionId: null,
      });
      expect(await db.$count(chatSessions)).toBe(0);
      expect(tasks).toEqual([expect.stringContaining(text)]);
    });

    it("is none for a run whose schedule holds none", async () => {
      const run = await fired((await scheduled(await seedAgent({ message: {} }))).id);
      expect(run).toMatchObject({
        status: "success",
        message: null,
        messageAuthored: null,
        input: null,
      });
    });

    it("fails the run when the agent has changed under it, and leaves the schedule on", async () => {
      const properties = { customer: TEXT };
      const required = ["customer"];
      const reading = { properties: { document: FILE }, required: ["document"] };
      const noFile = "Field 'document' takes a file, and none is given";
      for (const [name, message, next, error] of [
        ["needing", null, { message: { required: true } }, "needs a message to start"],
        ["silent", HELLO, { properties }, "takes no message"],
        ["both", HELLO, { message: {}, properties, required }, "input.customer: "],
        ["locked", HELLO, { message: {}, properties, required }, "requires `customer`, locked"],
        ["reading", null, reading, noFile],
        ["told", HELLO, { message: { attachments: true }, ...reading }, noFile],
      ] as const) {
        const agent = await seedAgent({ message: {}, properties }, name);
        const { id } = await scheduled(agent, { message });
        await publish(agent, "2.0.0", next as Declared);
        if (name === "locked") await lock(agent, required);
        expect(await fired(id), name).toMatchObject({
          status: "failed",
          error: expect.stringContaining(error),
        });
        expect(await stored(id), name).toMatchObject({ enabled: true, disabledReason: null });
      }
    });
  });
});
