// SPDX-License-Identifier: Apache-2.0

/**
 * An agent conversation, written by two at once: each message sent in it goes on from the last one,
 * and none waits in a circle. The order of the locks: `docs/architecture/ASSISTANT.md` § "Lock order".
 */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { eq, ne } from "drizzle-orm";
import { chatSessions, runs } from "@appstrate/db/schema";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { ConversationMove } from "../../../src/services/agent-conversations.ts";
import { resolveRunContinuation } from "../../../src/services/run-continuation.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { deleteSpace } from "../../../src/services/spaces.ts";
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

const LONG_AGO = new Date(Date.UTC(2026, 0, 1));

describeRequiresPostgres("an agent conversation, written by two at once", () => {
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
    message: { text: "Hello", files: [] },
    messageAuthored: true,
  });
  const previous = () => ({ id: opener, exchangeId: null });

  const creating = (
    conversation: ConversationMove,
    continuation?: Awaited<ReturnType<typeof resolveRunContinuation>>,
  ) => {
    const actor = { type: "user" as const, id: ctx.user.id };
    return () =>
      createRun(scope, {
        id: `run_${crypto.randomUUID()}`,
        packageId: agent,
        actor,
        input: {},
        message: { text: "Go on", files: [] },
        messageAuthored: true,
        modelId: null,
        inferenceRoute: null,
        versionRef: "draft",
        continuation,
        conversation,
      });
  };
  /** A message of the person to `lastRunId`, in the conversation `id` if given, judged as its door does. */
  async function sending(lastRunId: string, id?: string) {
    const continuation = await resolveRunContinuation(scope, {
      saved: { agent: { id: agent, source: "local" } as never, overrideVersionLabel: undefined },
      previousRunId: lastRunId,
      mayContinue: () => true,
      by: { actor: { type: "user", id: ctx.user.id }, runId: null },
      resends: false,
    });
    const conversation = id === undefined ? { lastRunId } : { id, lastRunId, opens: true };
    return creating(conversation, continuation);
  }
  /** A conversation of the person that ends on `headRunId`. */
  const conversationOn = async (headRunId: string) => {
    const id = mintSessionId();
    await db.insert(chatSessions).values({
      id,
      ...scope,
      userId: ctx.user.id,
      exchangeId: opener,
      headRunId,
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
    });
    return id;
  };
  /** A run that continues the opener, going on until {@link cancel} ends it. */
  const going = async () =>
    (await seedTurn(ctx, agent, { ...turn(), status: "running", previous: previous() })).id;
  const headers = () => ({ ...authHeaders(ctx), "X-Space-Id": scope.spaceId });
  const cancel = async (id: string, statuses = [200]) => {
    const res = await app.request(`/api/runs/${id}/cancel`, { method: "POST", headers: headers() });
    expect(statuses, await res.clone().text()).toContain(res.status);
  };
  const rename = async (id: string) => {
    const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${id}`, {
      method: "PATCH",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Invoices" }),
    });
    expect(res.status, await res.clone().text()).toBe(204);
  };
  const stored = () => db.select().from(chatSessions);
  const continuing = (id: string) =>
    db.select({ id: runs.id }).from(runs).where(eq(runs.previousRunId, id));
  const lockRun = (id: string) => (tx: Pick<typeof db, "select">) =>
    tx.select({ id: runs.id }).from(runs).where(eq(runs.id, id)).for("update");
  const lockConversation = (tx: Pick<typeof db, "select">) =>
    tx.select().from(chatSessions).for("update");
  /** Both sends, let go together once both wait to be admitted: what each came to. */
  const together = async (sends: (() => Promise<unknown>)[]) => {
    const held = await holding((tx) => lockRunAdmission(tx, ctx.orgId));
    const sent = sends.map((send) => quiet(send()));
    await waitsOn(held.pid, sends.length);
    await held.release();
    const results = await Promise.allSettled(sent);
    return results
      .map((result) =>
        result.status === "fulfilled" ? "sent" : (result.reason as { code?: string }).code,
      )
      .toSorted();
  };

  it.each([
    ["first", async () => mintSessionId()],
    ["next", async () => conversationOn(opener)],
  ])("the same %s message sent twice: one run, one conversation", async (_, given) => {
    const id = await given();
    expect(await together([await sending(opener, id), await sending(opener, id)])).toEqual([
      "chat_head_moved",
      "sent",
    ]);
    const [run, ...more] = await continuing(opener);
    expect(more).toEqual([]);
    expect(await stored()).toMatchObject([{ id, headRunId: run!.id }]);
  });

  it("the same message that opens an exchange, sent twice: one run, one conversation", async () => {
    const id = mintSessionId();
    const sends = [1, 2].map(() => creating({ id, opens: true }));
    expect(await together(sends)).toEqual(["chat_head_moved", "sent"]);
    const [run, ...more] = await db.select({ id: runs.id }).from(runs).where(ne(runs.id, opener));
    expect(more).toEqual([]);
    expect(await stored()).toMatchObject([{ id, exchangeId: run!.id, headRunId: run!.id }]);
  });

  it("the same relaunch sent twice, naming the conversation: one run", async () => {
    const id = await conversationOn(opener);
    const sends = [1, 2].map(() => creating({ id, lastRunId: opener, opens: false }));
    expect(await together(sends)).toEqual(["chat_head_moved", "sent"]);
    const [run, ...more] = await db.select({ id: runs.id }).from(runs).where(ne(runs.id, opener));
    expect(more).toEqual([]);
    expect(await stored()).toMatchObject([{ id, exchangeId: run!.id, headRunId: run!.id }]);
  });

  it("two first messages from one run: two conversations, each on its own run", async () => {
    const ids = [mintSessionId(), mintSessionId()];
    const sends = [await sending(opener, ids[0]), await sending(opener, ids[1])];
    expect(await together(sends)).toEqual(["sent", "sent"]);
    const rows = await stored();
    expect(rows.map((row) => row.id).toSorted()).toEqual(ids.toSorted());
    expect(rows.map((row) => row.headRunId!).toSorted()).toEqual(
      (await continuing(opener)).map((run) => run.id).toSorted(),
    );
  });

  it("two replies from the page of its last message: one moves it, the other is beside", async () => {
    const id = await conversationOn(opener);
    expect(await together([await sending(opener), await sending(opener)])).toEqual([
      "sent",
      "sent",
    ]);
    const replies = (await continuing(opener)).map((run) => run.id);
    expect(replies).toHaveLength(2);
    const [row, ...more] = await stored();
    expect(more).toEqual([]);
    expect(row!.id).toBe(id);
    expect(replies).toContain(row!.headRunId!);
  });

  it("the end of its last message waits for it holding no run, itself ended", async () => {
    const run = await going();
    const id = await conversationOn(run);
    const held = await holding(lockConversation);
    const ending = quiet(cancel(run));
    await waitsOn(held.pid);
    const ended = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, run))
      .for("update", { skipLocked: true });
    expect(ended).toEqual([{ status: "cancelled" }]);
    const renaming = quiet(rename(id));
    await waiting(2);
    await held.release();
    await Promise.all([ending, renaming]);
    const [after] = await stored();
    expect(after!.title).toBe("Invoices");
    expect(after!.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
  });

  it.each([
    ["its agent's runs", () => deletePackageRuns(scope, agent)],
    ["its space", () => deleteSpace(ctx.orgId, scope.spaceId)],
  ])("the end of its last message and the deletion of %s: nothing left", async (_, remove) => {
    const run = await going();
    await conversationOn(run);
    const held = await holding(lockConversation);
    // Ended, then deleted before it is read again for the answer: not found.
    const ending = quiet(cancel(run, [200, 404]));
    await waitsOn(held.pid);
    const deleting = quiet<unknown>(remove());
    await waiting(2);
    await held.release();
    await Promise.all([ending, deleting]);
    expect(await stored()).toEqual([]);
    expect(await db.$count(runs)).toBe(0);
  });

  it("a deletion holds it before the runs", async () => {
    await conversationOn(opener);
    const held = await holding(lockRun(opener));
    const deleting = quiet(deletePackageRuns(scope, agent));
    await waitsOn(held.pid);
    expect(await db.select().from(chatSessions).for("update", { skipLocked: true })).toEqual([]);
    await held.release();
    await deleting;
    expect(await stored()).toEqual([]);
  });

  it("a reply holds it before the run that asked", async () => {
    const asked = await seedAskingTurn(ctx, agent, { ...turn(), previous: previous() });
    const id = await conversationOn(asked.id);
    const reply = await sending(asked.id);
    const held = await holding(lockRun(asked.id));
    const launching = quiet(reply());
    await waitsOn(held.pid);
    expect(await db.select().from(chatSessions).for("update", { skipLocked: true })).toEqual([]);
    const renaming = quiet(rename(id));
    await waiting(2);
    await held.release();
    await Promise.all([launching, renaming]);
    const [run] = await continuing(asked.id);
    expect(await stored()).toMatchObject([{ id, title: "Invoices", headRunId: run!.id }]);
  });
});
