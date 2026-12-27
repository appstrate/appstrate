// SPDX-License-Identifier: Apache-2.0

/**
 * Whom a run that asked waits for, by the way it was launched, in the four places that tell it: the
 * run itself, its door, the lists and the notice written as it ends. What each door then takes is in
 * `routes/run-answer-doors.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { notifications, runs } from "@appstrate/db/schema";
import type { RunStatus } from "@appstrate/core/run-status";
import type { Actor } from "../../../src/lib/actor.ts";
import {
  askingColumns,
  awaitedAnswerer,
  awaitsAnswerOf,
  mayAnswer,
  type ExpectedAnswerer,
} from "../../../src/services/run-answer.ts";
import { readAnsweringRuns } from "../../../src/services/state/related-runs.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";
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
  let agent: string;
  let elsewhere: string;
  let endUserId: string;
  let readers: Record<string, Actor>;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "awaiting" });
    // Launches, reads every run, and owns none of those below.
    const colleague = await memberHolding(ctx, ["agents:run", "runs:read-all"]);
    agent = `@${ctx.org.slug}/asking`;
    await seedAgent({ id: agent, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    elsewhere = (await seedSpace({ orgId: ctx.orgId })).id;
    endUserId = (await seedEndUser(scope())).id;
    readers = {
      person: { type: "user", id: ctx.user.id },
      colleague: { type: "user", id: colleague.user.id },
      endUser: { type: "end_user", id: endUserId },
      otherEndUser: { type: "end_user", id: (await seedEndUser(scope())).id },
    };
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const seed = async (row: Overrides = {}) =>
    (await seedRun({ packageId: agent, ...scope(), userId: ctx.user.id, ...row })).id;
  const asking = (row?: Overrides) => seed({ status: "input_required", ...row });

  /** Each way a run is launched, and whom it waits for; `told`: who finds it in a list, or is notified. */
  const LAUNCHED: {
    by: string;
    ask: (row?: Overrides) => Promise<string>;
    awaits: ExpectedAnswerer | null;
    told?: string;
  }[] = [
    {
      by: "for a person, by hand, by a schedule or with a key",
      ask: asking,
      awaits: "user",
      told: "person",
    },
    {
      by: "for an end-user",
      ask: (row) => asking({ userId: null, endUserId, ...row }),
      awaits: "end_user",
      told: "endUser",
    },
    {
      by: "by a run outside a tree, through the platform's own tools",
      ask: async (row) => asking({ originRunId: await seed(), ...row }),
      awaits: "user",
      told: "person",
    },
    {
      by: "by a parent run",
      ask: async (row) => {
        const parent = await seed();
        return asking({ originRunId: parent, rootRunId: parent, ...row });
      },
      awaits: "run",
    },
    {
      by: "by a parent run that was deleted",
      ask: async (row) => asking({ rootRunId: await seed(), ...row }),
      awaits: "user",
      told: "person",
    },
    {
      by: "by a conversation",
      ask: async (row) =>
        asking({
          originRunId: await seed(),
          originChatSessionId: await seedConversation(ctx),
          ...row,
        }),
      awaits: "chat",
    },
    {
      by: "as a message of a conversation",
      ask: async (row) =>
        (
          await seedMessage(ctx, null, await seedConversation(ctx), {
            status: "input_required",
            ...row,
          })
        ).id,
      awaits: "message",
    },
    { by: "for nobody", ask: (row) => asking({ userId: null, ...row }), awaits: null },
  ];

  const rowOf = async (id: string) =>
    (await db.select(askingColumns).from(runs).where(eq(runs.id, id)))[0]!;
  async function awaited(runId: string) {
    const answered = (await readAnsweringRuns(ctx.orgId, sql`true`, [runId])).has(runId);
    return awaitedAnswerer(scope(), { ...(await rowOf(runId)), answered });
  }
  /** Those of the readers whose lists hold `runId` under `awaiting_answer=me`. */
  async function listedTo(runId: string, spaces = [ctx.defaultSpaceId, elsewhere]) {
    const held: string[] = [];
    for (const [name, reader] of Object.entries(readers)) {
      const waiting = await awaitsAnswerOf(reader, ctx.orgId, spaces);
      if (await db.$count(runs, and(eq(runs.id, runId), waiting))) held.push(name);
    }
    return held;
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

  for (const { by, ask, awaits, told } of LAUNCHED) {
    it(`launched ${by}: ${awaits ?? "nobody"}`, async () => {
      for (const { state, row, continued, waits } of STATES) {
        const id = await ask(row);
        if (continued) await seed({ previousRunId: id, conversationId: id, status: continued });
        expect({ state, run: await awaited(id), lists: await listedTo(id) }).toEqual({
          state,
          run: waits ? awaits : null,
          lists: waits && told ? [told] : [],
        });
        // As it ends, before anything continues it: a question asked is told, whatever comes next.
        await recordRunFinished(scope(), id);
        const asked = (row?.status ?? "input_required") === "input_required";
        expect({ state, notified: await notifiedOf(id) }).toEqual({
          state,
          notified: asked && told ? [told] : [],
        });
      }
    });
  }

  it("takes no answer of a run's door, asked by a message or for nobody", async () => {
    const from = await seedMessage(ctx, null, await seedConversation(ctx));
    for (const { by, ask, awaits } of LAUNCHED) {
      if (awaits !== "message" && awaits !== null) continue;
      const run = await rowOf(await ask());
      for (const actor of [...Object.values(readers), null]) {
        for (const runId of [null, run.id, from.id]) {
          expect(await mayAnswer(db, ctx.orgId, run, { actor, runId }), by).toBe(false);
        }
      }
    }
  });

  it("names nobody once the person may no longer run agents there, though they read the run", async () => {
    const reader = await memberHolding(ctx, ["runs:read"]);
    const id = await asking({ userId: reader.user.id });
    readers.reader = { type: "user", id: reader.user.id };
    expect({ run: await awaited(id), lists: await listedTo(id) }).toEqual({ run: null, lists: [] });
  });

  it("lists the runs of the spaces that are read alone, and none without an actor", async () => {
    const id = await asking();
    expect(await listedTo(id, [elsewhere])).toEqual([]);
    expect(await listedTo(id, [])).toEqual([]);
    const nobody = await awaitsAnswerOf(null, ctx.orgId, [ctx.defaultSpaceId]);
    expect(await db.$count(runs, nobody)).toBe(0);
  });
});
