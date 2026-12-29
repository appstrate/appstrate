// SPDX-License-Identifier: Apache-2.0

/**
 * A message's writers beside those of files, runs and packages, in the one lock order of
 * `docs/architecture/ASSISTANT.md` § "Lock order": each pair here waited in a circle under another.
 * The erasure's own: `assistant-erase-concurrency.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { db, toRows } from "@appstrate/db/client";
import { chatSessions, files, organizations, packages, runs } from "@appstrate/db/schema";
import { lockOrganizationRow } from "../../../src/lib/db-helpers.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { createProposal } from "../../../src/services/assistant/proposals.ts";
import { claimMessage } from "../../../src/services/chat-messages/claim.ts";
import { tellEndWithEntry } from "../../../src/services/chat-messages/conversation.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { postOwedNotices } from "../../../src/services/chat-messages/owed-runs.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { openInProcessEventSink } from "../../../src/services/run-loop/in-process-sink.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { createRun, deletePackageRuns } from "../../../src/services/state/runs.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import {
  messageClaim,
  seedConversation,
  seedLaunchedRun,
  seedMessage,
} from "../../helpers/message-fixtures.ts";
import { heldTransactions, quiet, waitsOn } from "../../helpers/pg-locks.ts";
import { seedPackage, seedRun } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";

initRunLimits();

describeRequiresPostgres("a message's writers and others at once", () => {
  let ctx: TestContext;
  let assistant: Assistant;
  let chatSessionId: string;
  let messageId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    assistant = await assistantOf(ctx);
    chatSessionId = await seedConversation(ctx);
    messageId = (
      await seedMessage(ctx, assistant.packageId, chatSessionId, {
        spaceId: assistant.scope.spaceId,
      })
    ).id;
  });

  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  /** A message sent on the head `headRunId`, that goes on from `previousRunId`. */
  const claimOn = (headRunId: string, previousRunId: string | null) =>
    claimMessage(
      messageClaim(assistant, {
        chatSessionId,
        read: { spaceId: ctx.defaultSpaceId, restricted: false, headRunId },
        previousRunId,
      }),
    );

  it("a file published as its message ends: both are stored", async () => {
    // The end holds the message's row, then stores its closing entry.
    const ending = await holding(
      (tx) => tx.select().from(runs).where(eq(runs.id, messageId)).for("update"),
      (tx) =>
        appendTranscriptEntries(
          { orgId: ctx.orgId },
          { runId: messageId },
          [{ kind: "step", type: "turn_end", level: "info", data: {} }],
          tx,
        ),
    );
    const publishing = quiet(
      createFileFromStream(
        assistant.scope,
        messageId,
        { userId: ctx.user.id, endUserId: null },
        null,
        { name: "report.txt", mime: "text/plain", body: new Blob(["done"]).stream() },
      ),
    );
    await waitsOn(ending.pid);
    await ending.release();
    await publishing;
    expect(await db.select().from(files).where(eq(files.runId, messageId))).toHaveLength(1);
  });

  it("a run launched on a file of a conversation being deleted: refused, the file gone", async () => {
    await db.insert(files).values({
      id: "file_input",
      orgId: ctx.orgId,
      spaceId: assistant.scope.spaceId,
      userId: ctx.user.id,
      chatSessionId,
      purpose: "user_upload",
      storageKey: "files/file_input",
      name: "input.txt",
      mime: "text/plain",
      size: 1,
      sha256: "0".repeat(64),
    });
    const agent = "@acme/reader";
    await seedPackage({ id: agent, orgId: ctx.orgId });
    // The deletion stops once it holds the message, before the files.
    const conversation = await holding((tx) =>
      tx.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)).for("key share"),
    );
    const deleting = quiet(deleteConversation(ctx.orgId, chatSessionId));
    await waitsOn(conversation.pid);
    const launching = quiet(
      createRun(assistant.scope, {
        id: "run_launched",
        packageId: agent,
        actor: { type: "user", id: ctx.user.id },
        input: null,
        modelId: null,
        inferenceRoute: null,
        consumedFileIds: ["file_input"],
        launchOrigin: { runId: messageId, toolCallId: null },
      }),
    );
    await Bun.sleep(300);
    await conversation.release();
    await deleting;
    await expect(launching).rejects.toMatchObject({ code: "file_unavailable" });
    expect(await db.select().from(files)).toEqual([]);
  });

  it("a proposal stored as its message is deleted: neither waits in a circle", async () => {
    // As the deletion of the organization takes them: its row, then the message.
    const deleting = await holding(
      (tx) => tx.select().from(organizations).where(eq(organizations.id, ctx.orgId)).for("update"),
      (tx) => tx.select().from(runs).where(eq(runs.id, messageId)).for("update"),
    );
    const propose = () =>
      createProposal(
        assistant,
        { runId: messageId, chatSessionId },
        { reason: "You asked", changes: [{ kind: "memory", enabled: false }] },
      );
    const proposing = quiet(propose());
    await waitsOn(deleting.pid);
    await deleting.release();
    expect(await proposing).toMatchObject({ status: "open", runId: messageId });

    await deleteConversation(ctx.orgId, chatSessionId);
    await expect(propose()).rejects.toMatchObject({ status: 404 });
  });

  it("the deletion of an agent's runs and a placement of the agent: both end", async () => {
    const agent = "@acme/reader";
    await seedPackage({ id: agent, orgId: ctx.orgId });
    await seedRun({ packageId: agent, ...assistant.scope, userId: ctx.user.id, status: "success" });
    // As the activation doors take them: the package, then the organization.
    const placing = await holding(
      (tx) => tx.select().from(packages).where(eq(packages.id, agent)).for("share"),
      (tx) => lockOrganizationRow(tx, ctx.orgId, "share"),
    );
    const deleting = quiet(deletePackageRuns(assistant.scope, agent));
    await waitsOn(placing.pid);
    await placing.release();
    expect(await deleting).toEqual({ deleted: 1, messagesKept: 0 });
  });

  it("a message sent: each lock is held before the next is asked for", async () => {
    const order = [
      { table: organizations, id: ctx.orgId },
      { table: packages, id: assistant.packageId },
      { table: runs, id: messageId },
      { table: chatSessions, id: chatSessionId },
    ];
    const lock = (tx: Pick<typeof db, "select">, { table, id }: (typeof order)[number]) =>
      tx.select({ id: table.id }).from(table).where(eq(table.id, id));
    for (const [at, held] of order.entries()) {
      const holder = await holding((tx) => lock(tx, held).for("update"));
      const sending = quiet(claimOn(messageId, null));
      await waitsOn(holder.pid);
      for (const later of order.slice(at + 1)) {
        expect(await lock(db, later).for("update", { skipLocked: true })).toHaveLength(1);
      }
      await holder.release();
      expect(await sending).toEqual({ claimed: true });
      await db
        .update(chatSessions)
        .set({ headRunId: messageId })
        .where(eq(chatSessions.id, chatSessionId));
    }
  });

  it("an entry that tells a run's end: each lock is held before the next is asked for", async () => {
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, messageId));
    const told = await seedLaunchedRun(ctx, chatSessionId, { status: "success" });
    const events = await openInProcessEventSink(messageId);
    const conversation = { orgId: ctx.orgId, sessionId: chatSessionId };
    const entry: TranscriptEntryBody = { kind: "message", role: "assistant", parts: [] };
    const order = [
      { table: runs, id: messageId },
      { table: chatSessions, id: chatSessionId },
      { table: runs, id: told.id },
    ];
    const lock = (tx: Pick<typeof db, "select">, { table, id }: (typeof order)[number]) =>
      tx.select({ id: table.id }).from(table).where(eq(table.id, id));
    for (const [at, held] of order.entries()) {
      const holder = await holding((tx) => lock(tx, held).for("update"));
      const storing = quiet(
        events.handle(transcriptEntryEvent(messageId, entry), (tx) =>
          tellEndWithEntry(tx, conversation, told.id),
        ),
      );
      await waitsOn(holder.pid);
      for (const later of order.slice(at + 1)) {
        expect(await lock(db, later).for("update", { skipLocked: true })).toHaveLength(1);
      }
      await holder.release();
      expect(await storing).toMatchObject({ entryId: expect.any(String) });
      const owed = db.select({ owed: runs.chatEndOwed }).from(runs).where(eq(runs.id, told.id));
      expect(await owed).toEqual([{ owed: false }]);
      await db.update(runs).set({ chatEndOwed: true }).where(eq(runs.id, told.id));
    }
  });

  it("a message sent as the person's assistant is deleted: refused", async () => {
    const leaving = await holding((tx) =>
      tx.delete(packages).where(eq(packages.id, assistant.packageId)),
    );
    const sending = quiet(claimOn(messageId, messageId));
    await waitsOn(leaving.pid);
    await leaving.release();
    expect(await sending).toEqual({ claimed: false, reason: "moved" });
  });

  it("an entry stored after another takes its position once that one is committed", async () => {
    const scope = { orgId: ctx.orgId };
    const entry: TranscriptEntryBody = { kind: "message", role: "assistant", parts: [] };
    const first = await holding((tx) =>
      appendTranscriptEntries(scope, { runId: messageId }, [entry], tx),
    );
    const lastPosition = async () =>
      toRows<{ last: string }>(
        await db.execute(sql`SELECT last_value::text AS last
          FROM pg_sequences WHERE sequencename = 'transcript_entries_id_seq'`),
      )[0]!.last;
    const taken = await lastPosition();
    // Under the conversation's own name: one turn for all its entries.
    const beside = { chatSessionId, turnId: "trn_beside" };
    const second = quiet(appendTranscriptEntries(scope, beside, [entry]));
    await waitsOn(first.pid);
    expect(await lastPosition()).toBe(taken);
    await first.release();
    expect(String((await second)[0])).not.toBe(taken);
  });

  it("another version of a message: the head and the one it goes on from come before the conversation", async () => {
    // Either may come last in id order.
    for (const [headRunId, previousRunId] of [
      ["run_a", "run_b"],
      ["run_d", "run_c"],
    ] as const) {
      for (const id of [previousRunId, headRunId]) {
        await seedMessage(ctx, assistant.packageId, chatSessionId, { id, entries: [] });
      }
      const last = await holding((tx) =>
        tx
          .select()
          .from(runs)
          .where(eq(runs.id, headRunId > previousRunId ? headRunId : previousRunId))
          .for("update"),
      );
      const sending = quiet(claimOn(headRunId, previousRunId));
      await waitsOn(last.pid);
      const free = await db
        .select({ id: chatSessions.id })
        .from(chatSessions)
        .where(eq(chatSessions.id, chatSessionId))
        .for("update", { skipLocked: true });
      expect(free).toHaveLength(1);
      await last.release();
      expect(await sending).toEqual({ claimed: true });
    }
  });

  it("a message sent as the last one is taken back and the conversation deleted: both end", async () => {
    await seedMessage(ctx, assistant.packageId, chatSessionId, {
      spaceId: assistant.scope.spaceId,
      previousRunId: messageId,
      entries: [],
    });
    // Taken back: the head is the message before it again.
    const takingBack = await holding((tx) =>
      tx
        .update(chatSessions)
        .set({ headRunId: messageId })
        .where(eq(chatSessions.id, chatSessionId)),
    );
    // Another version of the opening message: it holds the head alone, which is another one since.
    const sending = quiet(claimOn(messageId, null));
    await waitsOn(takingBack.pid);
    // As the deletion: the messages, then the conversation. The head taken back shares its run.
    const deletion = holding(
      (tx) => tx.select().from(runs).where(eq(runs.id, messageId)).for("update"),
      (tx) =>
        tx.select().from(chatSessions).where(eq(chatSessions.id, chatSessionId)).for("update"),
    );
    await waitsOn(takingBack.pid, 2);
    await takingBack.release();
    const deleting = await deletion;
    await waitsOn(deleting.pid);
    await deleting.release();
    expect(await sending).toEqual({ claimed: true });
  });

  describe("the runs of a conversation, told ended and deleted", () => {
    const agent = "@acme/reader";
    const lockable = (id: string) =>
      db.select({ id: runs.id }).from(runs).where(eq(runs.id, id)).for("update", {
        skipLocked: true,
      });

    beforeEach(async () => {
      await seedPackage({ id: agent, orgId: ctx.orgId });
      // Ended, and stored, in the reverse order of their ids.
      for (const [at, id] of ["run_c", "run_b", "run_a"].entries()) {
        await seedRun({
          id,
          packageId: agent,
          ...assistant.scope,
          userId: ctx.user.id,
          status: "success",
          completedAt: new Date(at),
          originChatSessionId: chatSessionId,
          chatEndOwed: true,
        });
      }
    });

    const writers = {
      "telling their ends": () => postOwedNotices({ orgId: ctx.orgId, sessionId: chatSessionId }),
      "deleting them": () => deletePackageRuns(assistant.scope, agent),
    };
    for (const [writer, write] of Object.entries(writers)) {
      it(`${writer} takes them in id order`, async () => {
        const first = await holding((tx) =>
          tx.select().from(runs).where(eq(runs.id, "run_a")).for("update"),
        );
        const writing = quiet<unknown>(write());
        await waitsOn(first.pid);
        expect(await lockable("run_c")).toHaveLength(1);
        await first.release();
        await writing;
      });
    }
  });
});
