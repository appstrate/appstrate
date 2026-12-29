// SPDX-License-Identifier: Apache-2.0

/**
 * A named conversation, written by two at once: one for an exchange, and none waits in a circle.
 * The order of the locks: `docs/architecture/ASSISTANT.md` § "Lock order".
 */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { chatSessions, runs } from "@appstrate/db/schema";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import { deleteSpace } from "../../../src/services/spaces.ts";

import { resolveRunContinuation } from "../../../src/services/run-continuation.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import {
  createRun,
  deletePackageRuns,
  lockRunAdmission,
} from "../../../src/services/state/runs.ts";
import { getTestApp } from "../../helpers/app.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { heldTransactions, quiet, waiting, waitsOn } from "../../helpers/pg-locks.ts";
import { seedAgent, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";

const app = getTestApp();
initRunLimits();

describeRequiresPostgres("a named conversation, written by two at once", () => {
  let ctx: TestContext;
  let agent: string;
  let scope: SpaceScope;
  let opener: string;
  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    agent = `@${ctx.org.slug}/agent`;
    await seedAgent({ id: agent, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    // Not the default space, which is never deleted.
    scope = { orgId: ctx.orgId, spaceId: (await seedSpace({ orgId: ctx.orgId })).id };
    opener = (await seedTurn(ctx, agent, turn())).id;
  });

  const turn = () => ({
    spaceId: scope.spaceId,
    versionRef: "draft",
    messageField: "message",
    input: { message: "Hello" },
    authoredFields: ["message"],
  });

  /** A reply of the person from the dashboard to `runId`, judged once as its door does. */
  async function replying(runId = opener) {
    const actor = { type: "user" as const, id: ctx.user.id };
    const continuation = await resolveRunContinuation(scope, {
      saved: { agent: { id: agent, source: "local" } as never, overrideVersionLabel: undefined },
      previousRunId: runId,
      mayContinue: () => true,
      by: { actor, runId: null },
      resends: false,
    });
    return () =>
      createRun(scope, {
        id: `run_${crypto.randomUUID()}`,
        packageId: agent,
        actor,
        input: { message: "Go on" },
        authoredFields: ["message"],
        messageField: "message",
        modelId: null,
        inferenceRoute: null,
        versionRef: "draft",
        continuation,
        fromDashboard: { answer: undefined },
      });
  }
  const name = async () => {
    const [row] = await db
      .insert(chatSessions)
      .values({
        id: `chs_${"a".repeat(32)}`,
        ...scope,
        userId: ctx.user.id,
        exchangeId: opener,
        updatedAt: new Date(Date.UTC(2026, 0, 1)),
      })
      .returning();
    return row!;
  };
  /** A run of the exchange, going on until {@link cancel} ends it. */
  const going = async () =>
    (
      await seedTurn(ctx, agent, {
        ...turn(),
        status: "running",
        previous: { id: opener, conversationId: null },
      })
    ).id;
  const cancel = async (id: string) => {
    const headers = { ...authHeaders(ctx), "X-Space-Id": scope.spaceId };
    const res = await app.request(`/api/runs/${id}/cancel`, { method: "POST", headers });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const stored = () => db.select().from(chatSessions);
  const lockRun = (id: string) => (tx: Pick<typeof db, "select">) =>
    tx.select({ id: runs.id }).from(runs).where(eq(runs.id, id)).for("update");
  const lockConversation = (tx: Pick<typeof db, "select">) =>
    tx.select().from(chatSessions).where(eq(chatSessions.exchangeId, opener)).for("update");

  it("two replies: two runs, one conversation", async () => {
    const [first, second] = [await replying(), await replying()];
    const held = await holding((tx) => lockRunAdmission(tx, ctx.orgId));
    const replies = [quiet(first()), quiet(second())];
    await waitsOn(held.pid, 2);
    await held.release();
    await Promise.all(replies);
    expect(await db.$count(runs, eq(runs.conversationId, opener))).toBe(2);
    expect(await stored()).toMatchObject([{ exchangeId: opener, title: "Hello" }]);
  });

  it("the end of a run waits for the conversation holding no run, itself ended", async () => {
    const before = await name();
    const run = await going();
    const held = await holding(lockConversation);
    const ending = quiet(cancel(run));
    await waitsOn(held.pid);
    const ended = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, run))
      .for("update", { skipLocked: true });
    expect(ended).toEqual([{ status: "cancelled" }]);
    await held.release();
    await ending;
    const [after] = await stored();
    expect(after!.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });

  it.each([
    ["its agent's runs", () => deletePackageRuns(scope, agent)],
    ["its space", () => deleteSpace(ctx.orgId, scope.spaceId)],
  ])("the end of a run and the deletion of %s: both end, nothing left", async (_, remove) => {
    await name();
    const run = await going();
    const held = await holding(lockConversation);
    const ending = quiet(cancel(run));
    await waitsOn(held.pid);
    const deleting = quiet<unknown>(remove());
    await waiting(2);
    await held.release();
    await Promise.all([ending, deleting]);
    expect(await stored()).toEqual([]);
    expect(await db.$count(runs)).toBe(0);
  });

  it("a deletion holds the conversation before the runs", async () => {
    await name();
    const held = await holding(lockRun(opener));
    const deleting = quiet(deletePackageRuns(scope, agent));
    await waitsOn(held.pid);
    expect(await db.select().from(chatSessions).for("update", { skipLocked: true })).toEqual([]);
    await held.release();
    await deleting;
    expect(await stored()).toEqual([]);
  });

  it("the end of a run and a reply: both end, the conversation first held by the reply", async () => {
    await name();
    const run = await going();
    const asked = await seedAskingTurn(ctx, agent, {
      ...turn(),
      previous: { id: opener, conversationId: null },
    });
    const reply = await replying(asked.id);
    // The reply holds the conversation, and waits for the run that asked.
    const held = await holding(lockRun(asked.id));
    const launching = quiet(reply());
    await waitsOn(held.pid);
    expect(await db.select().from(chatSessions).for("update", { skipLocked: true })).toEqual([]);
    const ending = quiet(cancel(run));
    await waiting(2);
    await held.release();
    await Promise.all([launching, ending]);
    expect(await db.$count(runs, eq(runs.previousRunId, asked.id))).toBe(1);
    expect(await stored()).toHaveLength(1);
  });
});
