// SPDX-License-Identifier: Apache-2.0

/** One message at a time in a conversation: what taking its turn writes, and what a refusal leaves. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { isEmbeddedDb } from "@appstrate/db/client";
import { chatSessions, organizations, packages, runs } from "@appstrate/db/schema";
import { ApiError } from "@appstrate/core/api-errors";
import {
  claimMessage,
  releaseMessage,
  type MessageClaim,
} from "../../../src/services/chat-messages/claim.ts";
import { showVersion } from "../../../src/services/chat-messages/show-version.ts";
import {
  deleteConversation,
  deleteMessageRuns,
} from "../../../src/services/chat-messages/delete.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { messageClaim, seedConversation } from "../../helpers/message-fixtures.ts";
import { heldTransactions, quiet, waitsOn } from "../../helpers/pg-locks.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";

describe("taking a conversation's turn", () => {
  let ctx: TestContext;
  let assistant: Assistant;
  let chatSessionId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    assistant = await assistantOf(ctx);
    chatSessionId = await seedConversation(ctx);
  });

  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  /** The conversation as a launch read it, answered up to `headRunId`. */
  const readAt = (headRunId: string | null) => ({
    spaceId: ctx.defaultSpaceId,
    restricted: false,
    headRunId,
  });
  const message = ({ read = readAt(null), ...over }: Partial<MessageClaim> = {}) =>
    messageClaim(assistant, { chatSessionId, read, ...over });
  const conversation = async () =>
    (await db.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)))[0]!;
  const messages = () => db.select().from(runs).where(eq(runs.messageSessionId, chatSessionId));
  const end = (runId: string) =>
    db.update(runs).set({ status: "success", sinkClosedAt: new Date() }).where(eq(runs.id, runId));

  it("makes the first message the head, a conversation of its own", async () => {
    const claim = message();
    expect(await claimMessage(claim)).toEqual({ claimed: true });
    const [run] = await messages();
    expect(run).toMatchObject({
      id: claim.runId,
      status: "running",
      ofAssistant: true,
      previousRunId: null,
      conversationId: null,
      runNumber: null,
      bootDeadlineAt: null,
      spaceId: assistant.scope.spaceId,
    });
    expect((await conversation()).headRunId).toBe(claim.runId);
  });

  it("records the Conversation mark of the saved assistant, and of no agent none", async () => {
    await db
      .update(packages)
      .set({ draftManifest: { _meta: { "dev.appstrate/interaction": { mode: "conversation" } } } })
      .where(eq(packages.id, assistant.packageId));
    const marked = message();
    await claimMessage(marked);
    await end(marked.runId);
    await claimMessage(message({ read: readAt(marked.runId), packageId: null }));
    const modes = (await messages()).map((run) => [run.id === marked.runId, run.interactionMode]);
    expect(new Map(modes as [boolean, string | null][])).toEqual(
      new Map([
        [true, "conversation"],
        [false, null],
      ]),
    );
  });

  it("continues the head once it has ended", async () => {
    const first = message();
    const second = message({ read: readAt(first.runId) });
    const third = message({ read: readAt(second.runId) });
    await claimMessage(first);
    await end(first.runId);
    await claimMessage(second);
    await end(second.runId);
    expect(await claimMessage(third)).toEqual({ claimed: true });
    const run = (await messages()).find(({ id }) => id === third.runId);
    expect(run).toMatchObject({ previousRunId: second.runId, conversationId: first.runId });
  });

  it("asks no package of a message that runs on none", async () => {
    const claim = message({ packageId: null });
    expect(await claimMessage(claim)).toEqual({ claimed: true });
    expect((await conversation()).headRunId).toBe(claim.runId);
  });

  it("is refused once the assistant is deleted, and writes nothing", async () => {
    const { packageId } = assistant;
    const moved = { claimed: false, reason: "moved" } as const;
    await db.delete(packages).where(eq(packages.id, packageId));
    expect(await claimMessage(message())).toEqual(moved);
    expect(await messages()).toEqual([]);
    expect((await conversation()).headRunId).toBeNull();
    await db.delete(organizations).where(eq(organizations.id, ctx.orgId));
    await expect(claimMessage(message())).rejects.toMatchObject({ status: 404 });
  });

  it("is refused once the assistant is edited, its tools being another list's", async () => {
    const claim = message();
    await db
      .update(packages)
      .set({ lockVersion: claim.lockVersion! + 1 })
      .where(eq(packages.id, assistant.packageId));
    expect(await claimMessage(claim)).toEqual({ claimed: false, reason: "moved" });
    expect(await messages()).toEqual([]);
  });

  it("makes another version of a message the head, in place of what followed the first", async () => {
    const first = message();
    const second = message({ read: readAt(first.runId) });
    await claimMessage(first);
    await end(first.runId);
    await claimMessage(second);
    await end(second.runId);
    const again = message({ read: readAt(second.runId), previousRunId: first.runId });
    expect(await claimMessage(again)).toEqual({ claimed: true });
    expect((await conversation()).headRunId).toBe(again.runId);
    await end(again.runId);
    // Of the first message: a conversation of runs of its own, in the same one of the chat.
    const opening = message({ read: readAt(again.runId), previousRunId: null });
    expect(await claimMessage(opening)).toEqual({ claimed: true });
    const stored = new Map((await messages()).map((run) => [run.id, run]));
    expect(stored.size).toBe(4);
    expect(stored.get(again.runId)).toMatchObject({
      previousRunId: first.runId,
      conversationId: first.runId,
    });
    expect(stored.get(opening.runId)).toMatchObject({ previousRunId: null, conversationId: null });
    // Taken back, the head is the one it had found, not the message it went on from.
    await releaseMessage(opening, again.runId);
    expect((await conversation()).headRunId).toBe(again.runId);
  });

  it("gives the turn to one of many messages sent at once", async () => {
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => claimMessage(message())));
    expect(outcomes.filter((outcome) => outcome.claimed)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.claimed && o.reason === "in_flight")).toHaveLength(7);
    const stored = await messages();
    expect(stored).toHaveLength(1);
    expect((await conversation()).headRunId).toBe(stored[0]!.id);
  });

  it("gives the turn after an ended message to one of those that read it", async () => {
    const first = message();
    await claimMessage(first);
    await end(first.runId);
    const read = readAt(first.runId);
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => claimMessage(message({ read }))),
    );
    expect(outcomes.filter((outcome) => outcome.claimed)).toHaveLength(1);
    expect(await messages()).toHaveLength(2);
  });

  it("refuses a message that has not read the last one", async () => {
    const first = message();
    await claimMessage(first);
    await end(first.runId);
    expect(await claimMessage(message())).toEqual({ claimed: false, reason: "head_moved" });
  });

  it("refuses a message whose conversation changed its limit, or is another's", async () => {
    await db
      .update(chatSessions)
      .set({ restricted: true })
      .where(eq(chatSessions.id, chatSessionId));
    expect(await claimMessage(message())).toEqual({ claimed: false, reason: "moved" });
    const other = await createTestContext();
    expect(await claimMessage(message({ userId: other.user.id }))).toEqual({
      claimed: false,
      reason: "moved",
    });
    expect(await messages()).toHaveLength(0);
  });

  it("says a turn runs rather than that the limit moved", async () => {
    await claimMessage(message());
    await db
      .update(chatSessions)
      .set({ restricted: true })
      .where(eq(chatSessions.id, chatSessionId));
    expect(await claimMessage(message())).toEqual({ claimed: false, reason: "in_flight" });
  });

  it("leaves the conversation as it was when a claimed message is taken back", async () => {
    const first = message();
    const refused = message({ read: readAt(first.runId) });
    await claimMessage(first);
    await end(first.runId);
    expect(await claimMessage(refused)).toEqual({ claimed: true });
    await releaseMessage(refused, first.runId);
    expect((await messages()).map(({ id }) => id)).toEqual([first.runId]);
    expect((await conversation()).headRunId).toBe(first.runId);
    const next = message({ read: readAt(first.runId) });
    expect(await claimMessage(next)).toEqual({ claimed: true });
    const run = (await messages()).find(({ id }) => id === next.runId);
    expect(run!.previousRunId).toBe(first.runId);
  });

  it("leaves the conversation where it was among the others until something is stored of a message", async () => {
    const { updatedAt } = await conversation();
    const claim = message();
    await claimMessage(claim);
    await releaseMessage(claim, null);
    expect((await conversation()).updatedAt).toEqual(updatedAt);
  });

  it("keeps a message taken back once another continues it: what came before is still read", async () => {
    const first = message();
    const stopped = message({ read: readAt(first.runId) });
    const next = message({ read: readAt(stopped.runId) });
    await claimMessage(first);
    await end(first.runId);
    await claimMessage(stopped);
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, stopped.runId));
    await claimMessage(next);
    await releaseMessage(stopped, first.runId);
    const kept = new Map((await messages()).map((run) => [run.id, run]));
    expect(kept.get(stopped.runId)).toMatchObject({
      status: "cancelled",
      previousRunId: first.runId,
    });
    expect(kept.get(next.runId)!.previousRunId).toBe(stopped.runId);
    // Taken back in turn, the head it had found is still there.
    await releaseMessage(next, stopped.runId);
    expect((await conversation()).headRunId).toBe(stopped.runId);
  });

  it("keeps a version stopped then taken back once another one took its place", async () => {
    const first = message();
    const second = message({ read: readAt(first.runId) });
    await claimMessage(first);
    await end(first.runId);
    await claimMessage(second);
    await end(second.runId);
    const stopped = message({ read: readAt(second.runId), previousRunId: first.runId });
    const next = message({ read: readAt(stopped.runId), previousRunId: first.runId });
    await claimMessage(stopped);
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, stopped.runId));
    await claimMessage(next);
    // No message continues it, but it is the head the next one goes back to.
    await releaseMessage(stopped, second.runId);
    await releaseMessage(next, stopped.runId);
    expect((await conversation()).headRunId).toBe(stopped.runId);
    expect((await messages()).map(({ id }) => id).toSorted()).toEqual(
      [first.runId, second.runId, stopped.runId].toSorted(),
    );
  });

  it("deletes more messages than a statement takes parameters", async () => {
    const claim = message();
    await claimMessage(claim);
    const others = Array.from({ length: 70_000 }, (_, i) => `run_${i}`);
    await db.transaction((tx) => deleteMessageRuns(tx, ctx.orgId, [claim.runId, ...others]));
    expect(await messages()).toEqual([]);
  });

  it("leaves the head another message became when one is taken back late", async () => {
    const refused = message();
    await claimMessage(refused);
    await end(refused.runId);
    const next = message({ read: readAt(refused.runId), previousRunId: null });
    expect(await claimMessage(next)).toEqual({ claimed: true });
    await releaseMessage(refused, null);
    expect((await conversation()).headRunId).toBe(next.runId);
  });

  it("deletes a conversation with its messages, one of them still answering", async () => {
    const first = message();
    await claimMessage(first);
    await end(first.runId);
    await claimMessage(message({ read: readAt(first.runId) }));
    await deleteConversation(ctx.orgId, chatSessionId);
    expect(await messages()).toHaveLength(0);
    expect(await conversation()).toBeUndefined();
    expect(await claimMessage(message())).toEqual({ claimed: false, reason: "moved" });
  });

  // Rounds: which locks meet is the scheduler's to say.
  it("deletes a conversation while entries are stored, messages sent or taken back, and paths chosen, without a deadlock", async () => {
    const entry = {
      kind: "message" as const,
      role: "user" as const,
      parts: [{ type: "text" as const, content: "hello" }],
    };
    // A message deleted with its conversation takes no entry: that refusal alone is expected.
    const store = (runId: string) =>
      appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [entry]).catch((err: unknown) => {
        if (String(err instanceof Error && err.cause).includes("deadlock")) throw err;
      });
    for (let round = 0; round < 24; round++) {
      chatSessionId = await seedConversation(ctx);
      const first = message();
      const other = message({ read: readAt(first.runId), previousRunId: null });
      await claimMessage(first);
      await store(first.runId);
      let head = first.runId;
      if (round % 3 > 0) {
        await end(first.runId);
        await claimMessage(other);
        head = other.runId;
      }
      if (round % 2 === 0) await end(head);
      const second = message({
        read: readAt(head),
        previousRunId: round % 4 < 2 ? head : first.runId,
      });
      await Promise.all([
        store(first.runId),
        store(first.runId),
        claimMessage(second).then(async ({ claimed }) => {
          if (!claimed) return;
          await Promise.all([store(second.runId), store(second.runId)]);
          if (round % 4 === 0) await releaseMessage(second, head);
        }),
        showVersion(
          { orgId: ctx.orgId, sessionId: chatSessionId },
          { turnId: first.runId, headTurnId: head },
        ).catch((err: unknown) => {
          if (!(err instanceof ApiError)) throw err;
        }),
        deleteConversation(ctx.orgId, chatSessionId),
        store(first.runId),
      ]);
      expect(await conversation()).toBeUndefined();
      expect(await messages()).toHaveLength(0);
    }
  });

  it.skipIf(isEmbeddedDb)("waits for the message being claimed, then sees it", async () => {
    const winner = message();
    const claiming = await holding(
      (tx) =>
        tx.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)).for("update"),
      async (tx) => {
        await tx.insert(runs).values({
          id: winner.runId,
          orgId: ctx.orgId,
          spaceId: assistant.scope.spaceId,
          userId: ctx.user.id,
          packageId: assistant.packageId,
          status: "running",
          messageSessionId: chatSessionId,
        });
        await tx
          .update(chatSessions)
          .set({ headRunId: winner.runId })
          .where(eq(chatSessions.id, chatSessionId));
      },
    );
    const second = quiet(claimMessage(message()));
    await waitsOn(claiming.pid);
    await claiming.release();
    expect(await second).toEqual({ claimed: false, reason: "in_flight" });
    expect(await messages()).toHaveLength(1);
  });
});
