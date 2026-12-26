// SPDX-License-Identifier: Apache-2.0

/**
 * A message's writers beside those of files, runs and packages, in the one lock order of
 * `docs/architecture/ASSISTANT.md` § "Lock order": each pair here waited in a circle under another.
 * The erasure's own: `assistant-erase-concurrency.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, files, packages, runs } from "@appstrate/db/schema";
import { lockOrganizationRow } from "../../../src/lib/db-helpers.ts";
import type { Assistant } from "../../../src/services/assistant/assistant.ts";
import { claimMessage } from "../../../src/services/chat-messages/claim.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { postOwedNotices } from "../../../src/services/chat-messages/owed-runs.ts";
import { createFileFromStream } from "../../../src/services/files.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { createRun, deletePackageRuns } from "../../../src/services/state/runs.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { seedConversation, seedMessage } from "../../helpers/message-fixtures.ts";
import { heldTransactions, waitsOn } from "../../helpers/pg-locks.ts";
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
    const publishing = createFileFromStream(
      assistant.scope,
      messageId,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name: "report.txt", mime: "text/plain", body: new Blob(["done"]).stream() },
    );
    publishing.catch(() => {});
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
    const deleting = deleteConversation(ctx.orgId, chatSessionId);
    deleting.catch(() => {});
    await waitsOn(conversation.pid);
    const launching = createRun(assistant.scope, {
      id: "run_launched",
      packageId: agent,
      actor: { type: "user", id: ctx.user.id },
      input: null,
      modelId: null,
      inferenceRoute: null,
      consumedFileIds: ["file_input"],
      launchOrigin: { runId: messageId, toolCallId: null },
    });
    launching.catch(() => {});
    await Bun.sleep(300);
    await conversation.release();
    await deleting;
    await expect(launching).rejects.toMatchObject({ code: "file_unavailable" });
    expect(await db.select().from(files)).toEqual([]);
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
    const deleting = deletePackageRuns(assistant.scope, agent);
    deleting.catch(() => {});
    await waitsOn(placing.pid);
    await placing.release();
    expect(await deleting).toEqual({ deleted: 1, messagesKept: 0 });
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
    const sending = claimMessage({
      runId: "run_next",
      scope: assistant.scope,
      userId: ctx.user.id,
      chatSessionId,
      read: { spaceId: ctx.defaultSpaceId, restricted: false, headRunId: messageId },
      packageId: assistant.packageId,
      agentScope: null,
      agentName: null,
      model: { modelLabel: "Test", modelSource: "org", modelId: "m1", inferenceRoute: "proxy" },
      ceiling: { permissions: null, spaceIds: null, chatSessionId },
      choices: {},
    });
    sending.catch(() => {});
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
    expect(await sending).toEqual({ claimed: true, previousRunId: messageId });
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
        const writing = write();
        writing.catch(() => {});
        await waitsOn(first.pid);
        expect(await lockable("run_c")).toHaveLength(1);
        await first.release();
        await writing;
      });
    }
  });
});
