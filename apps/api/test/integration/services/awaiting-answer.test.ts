// SPDX-License-Identifier: Apache-2.0

/**
 * One rule says whom a run that asked waits for, and three places tell it: the run itself
 * (`awaitedAnswerer`), the lists (`awaitsAnswerOf`, in SQL) and the notice written as it ends. Every
 * line of the truth table is held to the three, for every reader.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { notifications, runs } from "@appstrate/db/schema";
import type { RunStatus } from "@appstrate/core/run-status";
import { actorOwns, type Actor } from "../../../src/lib/actor.ts";
import {
  askingColumns,
  awaitedAnswerer,
  awaitsAnswerOf,
} from "../../../src/services/run-answer.ts";
import { readAnsweringRuns } from "../../../src/services/state/related-runs.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";
import { ASKING_LINES, type AskingLine } from "../../helpers/asking-runs.ts";
import { createTestContext, memberHolding, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { seedAgent, seedEndUser, seedRun, seedSpace } from "../../helpers/seed.ts";

type Overrides = Partial<Parameters<typeof seedRun>[0]>;

/** What can be true of a run beside how it was launched; `waits`: whether it may still be answered. */
const STATES: { state: string; row?: Overrides; continued?: RunStatus; waits: boolean }[] = [
  { state: "waiting", waits: true },
  { state: "continued", continued: "success", waits: false },
  { state: "continued by a run that failed", continued: "failed", waits: false },
  { state: "abandoned", row: { status: "cancelled" }, waits: false },
  { state: "ended otherwise", row: { status: "success" }, waits: false },
];

describe("whom a run waits for", () => {
  let ctx: TestContext;
  /** Launches, reads every run, and owns none of those below. */
  let colleague: TestContext;
  let agent: string;
  let elsewhere: string;
  let endUserId: string;
  let readers: Record<string, Actor>;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "awaiting" });
    colleague = await memberHolding(ctx, ["agents:run", "runs:read-all"]);
    agent = `@${ctx.org.slug}/asking`;
    await seedAgent({ id: agent, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    elsewhere = (await seedSpace({ orgId: ctx.orgId })).id;
    const place = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    endUserId = (await seedEndUser(place)).id;
    readers = {
      person: { type: "user", id: ctx.user.id },
      colleague: { type: "user", id: colleague.user.id },
      endUser: { type: "end_user", id: endUserId },
      otherEndUser: { type: "end_user", id: (await seedEndUser(place)).id },
    };
  });

  const seedLine = async ({ run }: AskingLine, row: Overrides = {}, userId = ctx.user.id) => {
    const place = {
      packageId: agent,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: run.userId ? userId : null,
      endUserId: run.endUserId ? endUserId : null,
    };
    if (run.messageSessionId) {
      const asked = { status: "input_required" as const, ...row };
      return (await seedMessage(ctx, null, await seedConversation(ctx), asked)).id;
    }
    const launcher = run.originRunId || run.rootRunId ? await seedRun(place) : null;
    const asked = await seedRun({
      ...place,
      status: "input_required",
      originRunId: run.originRunId ? launcher!.id : null,
      rootRunId: run.rootRunId ? launcher!.id : null,
      originChatSessionId: run.originChatSessionId ? await seedConversation(ctx) : null,
      ...row,
    });
    return asked.id;
  };
  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const rowOf = async (id: string) =>
    (await db.select(askingColumns).from(runs).where(eq(runs.id, id)))[0]!;

  /** Those of the readers whose lists hold `runId` under `awaiting_answer=me`. */
  async function listedTo(runId: string, spaces = [ctx.defaultSpaceId, elsewhere]) {
    const held: string[] = [];
    for (const [name, reader] of Object.entries(readers)) {
      const waiting = await awaitsAnswerOf(reader, ctx.orgId, spaces);
      if (await db.$count(runs, and(eq(runs.id, runId), waiting))) held.push(name);
    }
    return held;
  }
  /** Those of the readers `awaitedAnswerer` names, the only ones it can: whom the run acts for. */
  async function awaited(runId: string) {
    const row = await rowOf(runId);
    const answering = await readAnsweringRuns(ctx.orgId, sql`true`, [runId]);
    const who = await awaitedAnswerer(scope(), { ...row, answered: answering.has(runId) });
    if (who !== "user" && who !== "end_user") return [];
    return Object.keys(readers).filter((name) => actorOwns(readers[name]!, row));
  }
  async function notifiedOf(runId: string) {
    const rows = await db
      .select({ type: notifications.recipientType, id: notifications.recipientId })
      .from(notifications)
      .where(and(eq(notifications.runId, runId), eq(notifications.type, "run_input_required")));
    return rows.map(
      (row) =>
        Object.keys(readers).find(
          (name) => readers[name]!.type === row.type && readers[name]!.id === row.id,
        ) ?? "someone else",
    );
  }

  for (const line of Object.values<AskingLine>(ASKING_LINES)) {
    const reader = { user: "person", end_user: "endUser" }[line.expected as string];

    it(`${line.asking}: the rule, the lists and the notice name ${reader ?? "nobody"}`, async () => {
      for (const { state, row, continued, waits } of STATES) {
        const id = await seedLine(line, row);
        if (continued) {
          const goesOn = { previousRunId: id, conversationId: id, status: continued };
          await seedRun({ packageId: agent, ...scope(), ...goesOn });
        }
        const expected = waits && reader ? [reader] : [];
        expect({ state, rule: await awaited(id), lists: await listedTo(id) }).toEqual({
          state,
          rule: expected,
          lists: expected,
        });
        // As it ends, before anything continues it: a question asked is told, whatever comes next.
        await recordRunFinished(scope(), id);
        const asked = (row?.status ?? "input_required") === "input_required";
        expect({ state, notified: await notifiedOf(id) }).toEqual({
          state,
          notified: asked && reader ? [reader] : [],
        });
      }
    });
  }

  it("names nobody once the person may no longer run agents there, though they read the run", async () => {
    const reader = await memberHolding(ctx, ["runs:read"]);
    const id = await seedLine(ASKING_LINES.person, {}, reader.user.id);
    readers.reader = { type: "user", id: reader.user.id };
    expect({ rule: await awaited(id), lists: await listedTo(id) }).toEqual({ rule: [], lists: [] });
  });

  it("lists the runs of the spaces that are read alone, and none without an actor", async () => {
    const id = await seedLine(ASKING_LINES.person);
    expect(await listedTo(id, [elsewhere])).toEqual([]);
    expect(await listedTo(id, [])).toEqual([]);
    const nobody = await awaitsAnswerOf(null, ctx.orgId, [ctx.defaultSpaceId]);
    expect(await db.$count(runs, nobody)).toBe(0);
  });
});
