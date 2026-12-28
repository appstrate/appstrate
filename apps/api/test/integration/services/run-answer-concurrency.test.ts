// SPDX-License-Identifier: Apache-2.0

/**
 * A run that asked, settled by two at once: one answers or abandons it, whoever comes second finds
 * what the first did, and none waits in a circle with a deletion. The order of the locks:
 * `docs/architecture/ASSISTANT.md` § "Lock order".
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, eq, isNull, sql } from "drizzle-orm";
import { chatSessions, notifications, packages, runs } from "@appstrate/db/schema";
import { toRows } from "@appstrate/db/client";
import type { ApiError } from "../../../src/lib/errors.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { claimMessage } from "../../../src/services/chat-messages/claim.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { removeMember } from "../../../src/services/organizations.ts";
import { abandonRun } from "../../../src/services/run-abandon.ts";
import { resolveRunContinuation } from "../../../src/services/run-continuation.ts";
import { settleAskingRun } from "../../../src/services/run-answer.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { deleteEndUser } from "../../../src/services/end-users.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";
import { deleteSpace } from "../../../src/services/spaces.ts";
import { createRun, deletePackageRuns } from "../../../src/services/state/runs.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { PERIOD, seedAskingTurn } from "../../helpers/conversation-fixtures.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { messageClaim, seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { heldTransactions, quiet, waitsOn } from "../../helpers/pg-locks.ts";
import { seedAgent, seedEndUser, seedOrgModelProviderKey, seedSpace } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";

initRunLimits();

describeRequiresPostgres("a run that asked, settled by two at once", () => {
  let ctx: TestContext;
  let agent: string;
  let scope: SpaceScope;
  let asked: string;
  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    agent = `@${ctx.org.slug}/asking`;
    await seedAgent({ id: agent, orgId: ctx.orgId, homeSpaceId: ctx.defaultSpaceId });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    asked = await ask();
  });

  /** Another run of the agent that asks, whose person is told if it waits for them. */
  async function ask(overrides: Parameters<typeof seedAskingTurn>[2] = {}) {
    const placed = { spaceId: scope.spaceId, versionRef: "draft", ...overrides };
    const { id } = await seedAskingTurn(ctx, agent, placed);
    await recordRunFinished(scope, id, db, [PERIOD]);
    return id;
  }
  const person = () => ({ type: "user" as const, id: ctx.user.id });
  const abandon = (runId = asked) => abandonRun(scope, runId, { actor: person(), runId: null });

  /** A launch that answers `runId`, judged once as its door does: what is left is its transaction. */
  async function answering(runId = asked, from: string | null = null, resends = false) {
    const continuation = await resolveRunContinuation(scope, {
      saved: { agent: { id: agent, source: "local" } as never, overrideVersionLabel: undefined },
      previousRunId: runId,
      mayContinue: () => true,
      by: { actor: person(), runId: from },
      resends,
    });
    return () =>
      createRun(scope, {
        id: `run_${crypto.randomUUID()}`,
        packageId: agent,
        actor: person(),
        input: null,
        modelId: null,
        inferenceRoute: null,
        versionRef: "draft",
        continuation,
        ...(from === null ? {} : { launchOrigin: { runId: from, toolCallId: null } }),
      });
  }

  const lockRun = (id: string) => (tx: Pick<typeof db, "select">) =>
    tx.select({ id: runs.id }).from(runs).where(eq(runs.id, id)).for("update");
  /**
   * Resolves once `n` transactions wait for a lock, whoever holds it. Of this database: the other test
   * processes have theirs on the same server.
   */
  async function waiting(n: number) {
    for (let left = 500; left > 0; left -= 1) {
      const [row] = toRows<{ n: number }>(
        await db.execute(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`),
      );
      if (row!.n >= n) return;
      await Bun.sleep(10);
    }
    throw new Error(`${n} transactions never waited`);
  }
  /** Starts `writers` while the run is held, so that each found it waiting; how each one ended. */
  async function atOnce(...writers: (() => Promise<unknown>)[]): Promise<string[]> {
    const held = await holding(lockRun(asked));
    const started: Promise<unknown>[] = [];
    for (const write of writers) {
      started.push(quiet(write()));
      await waiting(started.length);
    }
    await held.release();
    const ends = await Promise.allSettled(started);
    return ends.map((end) =>
      end.status === "fulfilled" ? "settled" : ((end.reason as ApiError).code ?? `${end.reason}`),
    );
  }
  const answersOf = (id: string) => db.$count(runs, eq(runs.previousRunId, id));
  const statusOf = async (id: string) =>
    (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]?.status;

  it("two answers: one run, and the other told it was answered", async () => {
    const [first, second, third] = [await answering(), await answering(), await answering()];
    expect(await atOnce(first, second, third)).toEqual([
      "settled",
      "run_already_answered",
      "run_already_answered",
    ]);
    expect(await answersOf(asked)).toBe(1);
  });

  it("the answers of two versions of a conversation: one run", async () => {
    const chatSessionId = await seedConversation(ctx);
    const [first, second] = [
      await seedMessage(ctx, null, chatSessionId),
      await seedMessage(ctx, null, chatSessionId),
    ];
    asked = await ask({ originChatSessionId: chatSessionId, originRunId: first.id });
    expect(
      await atOnce(await answering(asked, first.id), await answering(asked, second.id)),
    ).toEqual(["settled", "run_already_answered"]);
    expect(await answersOf(asked)).toBe(1);
  });

  it("an answer sent twice again, the run it started having failed: one run", async () => {
    await (
      await answering()
    )();
    await db.update(runs).set({ status: "failed" }).where(eq(runs.previousRunId, asked));
    const again = () => answering(asked, null, true);
    expect(await atOnce(await again(), await again())).toEqual(["settled", "run_already_answered"]);
    expect(await answersOf(asked)).toBe(2);
  });

  it("an answer and an abandon: the first alone", async () => {
    expect(await atOnce(await answering(), abandon)).toEqual(["settled", "run_already_answered"]);
    expect([await statusOf(asked), await answersOf(asked)]).toEqual(["input_required", 1]);

    asked = await ask();
    expect(await atOnce(abandon, await answering())).toEqual([
      "settled",
      "run_not_awaiting_answer",
    ]);
    expect([await statusOf(asked), await answersOf(asked)]).toEqual(["cancelled", 0]);
  });

  it("reads the notice of the question with what settles it, or not at all", async () => {
    const unread = (runId: string) =>
      db.$count(notifications, and(eq(notifications.runId, runId), isNull(notifications.readAt)));
    expect(await unread(asked)).toBe(1);
    const launch = await answering();
    await expect(
      db.transaction(async (tx) => {
        await settleAskingRun(tx, scope, asked, { actor: person(), runId: null });
        tx.rollback();
      }),
    ).rejects.toThrow();
    expect(await unread(asked)).toBe(1);
    expect(await atOnce(launch, abandon)).toEqual(["settled", "run_already_answered"]);
    expect(await unread(asked)).toBe(0);
  });

  /** `actor` abandons `runId` while `remove` deletes them, or its space: neither holds what the other waits for. */
  async function leaving(actor: Actor, runId: string, remove: () => Promise<unknown>) {
    const held = await holding(lockRun(runId));
    const abandoning = quiet(abandonRun(scope, runId, { actor, runId: null }));
    await waitsOn(held.pid);
    const removing = quiet(remove());
    await waiting(2);
    await held.release();
    await abandoning;
    await removing;
    expect(await db.$count(notifications, eq(notifications.runId, runId))).toBe(0);
    return statusOf(runId);
  }

  it("an abandon by an end-user being deleted: both end, no notice left", async () => {
    const { id } = await seedEndUser(scope);
    const runId = await ask({ userId: null, endUserId: id });
    const status = await leaving({ type: "end_user", id }, runId, () => deleteEndUser(scope, id));
    expect(status).toBe("cancelled");
  });

  it("an abandon by a member being removed, whose own model served the run: the same", async () => {
    const { user } = await memberContext(ctx, "member", "operator");
    const { orgId } = ctx;
    const { id: modelCredentialId } = await seedOrgModelProviderKey({
      orgId,
      ownerUserId: user.id,
    });
    const runId = await ask({ userId: user.id, modelCredentialId });
    const remover = { userId: ctx.user.id, firstPartySession: true };
    const remove = () => removeMember(orgId, user.id, remover);
    expect(await leaving({ type: "user", id: user.id }, runId, remove)).toBe("cancelled");
  });

  it("an abandon in a space being deleted: both end, the run gone", async () => {
    const { id: spaceId } = await seedSpace({ orgId: ctx.orgId });
    scope = { orgId: ctx.orgId, spaceId };
    expect(await leaving(person(), await ask(), () => deleteSpace(ctx.orgId, spaceId))).toBe(
      undefined,
    );
  });

  it("two abandons: once", async () => {
    expect(await atOnce(abandon, abandon)).toEqual(["settled", "run_not_awaiting_answer"]);
  });

  describe("from the chat", () => {
    let assistant: Assistant;
    beforeEach(async () => {
      assistant = await assistantOf(ctx);
      ({ packageId: agent, scope } = assistant);
      asked = await ask();
    });

    /** A message sent on a conversation opened to reply to the run that asked. */
    async function replying() {
      const chatSessionId = await seedConversation(ctx);
      await db
        .update(chatSessions)
        .set({ headRunId: asked })
        .where(eq(chatSessions.id, chatSessionId));
      return () =>
        claimMessage(
          messageClaim(assistant, {
            chatSessionId,
            read: { spaceId: ctx.defaultSpaceId, restricted: false, headRunId: asked },
          }),
        );
    }

    it("two conversations: one message", async () => {
      const [first, second] = [await replying(), await replying()];
      const ends = await atOnce(first, second);
      expect(ends.toSorted()).toEqual(["run_already_answered", "settled"]);
      expect(await answersOf(asked)).toBe(1);
    });

    it("a message and an answer, or an abandon: the first alone", async () => {
      const ends = await atOnce(await replying(), await answering());
      expect(ends.toSorted()).toEqual(["run_already_answered", "settled"]);
      expect(await answersOf(asked)).toBe(1);

      asked = await ask();
      const [message, abandoned] = await atOnce(await replying(), abandon);
      const answered = message === "settled";
      expect(abandoned).toBe(answered ? "run_already_answered" : "settled");
      expect([await statusOf(asked), await answersOf(asked)]).toEqual(
        answered ? ["input_required", 1] : ["cancelled", 0],
      );
    });

    it("holds the conversation, then the run that asked", async () => {
      const send = await replying();
      const [session] = await db
        .select({ id: chatSessions.id })
        .from(chatSessions)
        .where(eq(chatSessions.headRunId, asked));
      const held = await holding((tx) =>
        tx.select().from(chatSessions).where(eq(chatSessions.id, session!.id)).for("update"),
      );
      const sending = quiet(send());
      await waitsOn(held.pid);
      expect(
        await db
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, asked))
          .for("no key update", { skipLocked: true }),
      ).toHaveLength(1);
      await held.release();
      expect(await sending).toEqual({ claimed: true });
    });
  });

  describe("and a deletion", () => {
    let chatSessionId: string;
    let messageId: string;
    beforeEach(async () => {
      chatSessionId = await seedConversation(ctx);
      messageId = (await seedMessage(ctx, null, chatSessionId)).id;
      asked = await ask({ originChatSessionId: chatSessionId, originRunId: messageId });
    });

    it("of the conversation, once a message of it answers: both end, the run answered", async () => {
      const held = await holding(lockRun(asked));
      const launching = quiet((await answering(asked, messageId))());
      await waitsOn(held.pid);
      const deleting = quiet(deleteConversation(ctx.orgId, chatSessionId));
      await waiting(2);
      await held.release();
      await launching;
      await deleting;
      expect(await answersOf(asked)).toBe(1);
      expect(await db.$count(chatSessions)).toBe(0);
    });

    it("of the conversation, begun first: both end", async () => {
      const launch = await answering(asked, messageId);
      const held = await holding((tx) =>
        tx.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)).for("key share"),
      );
      const deleting = quiet(deleteConversation(ctx.orgId, chatSessionId));
      await waitsOn(held.pid);
      const launching = quiet(launch());
      await waiting(2);
      await held.release();
      await deleting;
      // The run now waits for its person, whom a message that is gone does not answer for.
      await expect(launching).rejects.toMatchObject({ code: "run_answer_not_yours" });
      expect(await answersOf(asked)).toBe(0);
    });

    it("of the runs, begun first: nothing is left to answer, nor to abandon", async () => {
      const launch = await answering(asked, messageId);
      const held = await holding((tx) =>
        tx.select().from(packages).where(eq(packages.id, agent)).for("share"),
      );
      const deleting = quiet(deletePackageRuns(scope, agent));
      await waitsOn(held.pid);
      const launching = quiet(launch());
      await waiting(2);
      await held.release();
      expect(await deleting).toMatchObject({ deleted: 2 });
      await expect(launching).rejects.toMatchObject({ code: "previous_run_context_unavailable" });
      await expect(abandon()).rejects.toMatchObject({ status: 404 });
      expect(await db.$count(runs, eq(runs.packageId, agent))).toBe(0);
    });

    it("of the runs, once one is answered: refused, a run is going on", async () => {
      const held = await holding(lockRun(asked));
      const launching = quiet((await answering(asked, messageId))());
      await waitsOn(held.pid);
      const deleting = quiet(deletePackageRuns(scope, agent));
      await waiting(2);
      await held.release();
      await launching;
      await expect(deleting).rejects.toMatchObject({ code: "run_in_progress" });
      expect(await answersOf(asked)).toBe(1);
    });
  });
});
