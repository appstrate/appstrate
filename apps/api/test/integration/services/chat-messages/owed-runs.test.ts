// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation is owed of the runs it launched, the notices that tell it with no message to
 * answer them, and the run of an agent, saved or inline, it may continue (`owed-runs.ts`). The
 * message those ends open is `chat-message-wake.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, files, packages, runs, transcriptEntries } from "@appstrate/db/schema";
import {
  lastAgentRuns,
  owedConversations,
  owedRuns,
  postOwedNotices,
  untoldEnds,
} from "../../../../src/services/chat-messages/owed-runs.ts";
import { projectStartRunPayload } from "@appstrate/core/start-run-client";
import type { RunNotice } from "@appstrate/shared-types/chat/run-notice";
import { appendTranscriptEntries } from "../../../../src/services/state/transcript.ts";
import { createTestContext, type TestContext } from "../../../helpers/auth.ts";
import { chatOf } from "../../../helpers/chat.ts";
import { truncateAll } from "../../../helpers/db.ts";
import { seedMessage } from "../../../helpers/message-fixtures.ts";
import { seedPackage, seedRun } from "../../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../../helpers/tier.ts";

type RunRow = typeof runs.$inferInsert;

describe("runs owed to a conversation", () => {
  let ctx: TestContext;
  let packageId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "reconcileorg" });
    const pkg = await seedPackage({ orgId: ctx.orgId, id: "@reconcileorg/writer" });
    packageId = pkg.id;
  });

  async function createSession() {
    const id = `chs_${crypto.randomUUID().replace(/-/g, "")}`;
    await db
      .insert(chatSessions)
      .values({ id, orgId: ctx.orgId, userId: ctx.user.id, title: null });
    return id;
  }

  const post = (sessionId: string, orgId = ctx.orgId) => postOwedNotices({ orgId, sessionId });

  async function createRun(chatSessionId: string | null, overrides: Partial<RunRow> = {}) {
    const run = await seedRun({
      packageId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "success",
      completedAt: new Date(),
      originChatSessionId: chatSessionId,
      chatEndOwed: chatSessionId !== null,
      ...overrides,
    });
    return run.id;
  }

  async function publishFile(runId: string, name: string, size = 22_846) {
    const id = `file_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(files).values({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      purpose: "agent_output",
      runId,
      packageId,
      userId: ctx.user.id,
      // The leading segment is the bucket (`FILES_BUCKET`), which
      // `parseStorageKey` splits back off at read time.
      storageKey: `files/${ctx.defaultSpaceId}/${id}/${name}`,
      name,
      mime: "text/html",
      size,
      sha256: "deadbeef",
    });
    return id;
  }

  /** The notices the conversation holds, as the thread reads them. */
  async function notices(sessionId: string): Promise<RunNotice[]> {
    return (await chatOf(ctx).transcript(sessionId)).flatMap((entry) =>
      entry.kind === "step" && entry.type === "turn_end" && entry.data.run_notice
        ? [entry.data.run_notice as RunNotice]
        : [],
    );
  }

  async function sessionRow(sessionId: string) {
    const [row] = await db
      .select({
        updatedAt: chatSessions.updatedAt,
        lastAnswerEntryId: chatSessions.lastAnswerEntryId,
      })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId))
      .limit(1);
    return row!;
  }

  it("refuses a notice while a message holds the conversation", async () => {
    const sessionId = await createSession();
    await seedMessage(ctx, null, sessionId, { status: "running" });
    const runId = await createRun(sessionId);
    expect(await post(sessionId)).toBe(0);
    expect(await owedRuns({ orgId: ctx.orgId, sessionId })).toMatchObject([{ id: runId }]);
    expect(await notices(sessionId)).toEqual([]);
  });

  it("says why no message could be opened, when there is a reason", async () => {
    const sessionId = await createSession();
    const runId = await createRun(sessionId);
    await postOwedNotices({ orgId: ctx.orgId, sessionId }, { reason: "no_model" });
    expect(await notices(sessionId)).toMatchObject([{ runId, reason: "no_model" }]);
  });

  it("detaches the relationship when its conversation is deleted", async () => {
    const sessionId = await createSession();
    const runId = await createRun(sessionId);

    await db.delete(chatSessions).where(eq(chatSessions.id, sessionId));

    const [row] = await db
      .select({ id: runs.id, chatSessionId: runs.originChatSessionId })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    expect(row).toEqual({ id: runId, chatSessionId: null });
  });

  it("posts the notice once, naming the run and its files", async () => {
    const sessionId = await createSession();
    const runId = await createRun(sessionId);
    const fileId = await publishFile(runId, "report.html");

    expect(await post(sessionId)).toBe(1);

    expect(await notices(sessionId)).toEqual([
      {
        runId,
        spaceId: ctx.defaultSpaceId,
        packageId,
        status: "success",
        files: [{ id: fileId, name: "report.html", size: 22_846 }],
      },
    ]);
    const [stored] = await db
      .select({ turnId: transcriptEntries.turnId })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.chatSessionId, sessionId));
    expect(stored!.turnId).toBe(`run_notice_${runId}`);

    // The conversation is now flagged unread, so the sidebar surfaces the delivery.
    const [session] = await db
      .select({
        lastAnswerEntryId: chatSessions.lastAnswerEntryId,
        lastReadEntryId: chatSessions.lastReadEntryId,
      })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId))
      .limit(1);
    expect(session!.lastAnswerEntryId).not.toBeNull();
    expect(session!.lastReadEntryId).toBeNull();
  });

  it("does not double-post on a replayed terminal event", async () => {
    const sessionId = await createSession();
    const runId = await createRun(sessionId);
    await publishFile(runId, "report.html");

    expect(await post(sessionId)).toBe(1);
    const before = await sessionRow(sessionId);
    expect(await post(sessionId)).toBe(0);
    expect(await post(sessionId)).toBe(0);

    expect(await notices(sessionId)).toHaveLength(1);
    // …and the replay must not have touched the session either: `chat_sessions` is listed
    // `desc(updatedAt)`, so a replay would lift the conversation to the top with nothing new.
    const after = await sessionRow(sessionId);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it("holds a run for told once a call returned it ended, unless it is still owed", async () => {
    const sessionId = await createSession();
    const conversation = { orgId: ctx.orgId, sessionId };
    const message = await seedMessage(ctx, null, sessionId, { entries: [] });
    const launched = { originRunId: message.id };
    const returned = await createRun(sessionId, { ...launched, chatEndOwed: false });
    const listed = await createRun(sessionId, launched);
    const silent = await createRun(sessionId, { ...launched, chatEndOwed: false });
    const texts = [returned, listed].map((id) => ({
      type: "text",
      text: JSON.stringify(projectStartRunPayload({ id, packageId, status: "success" }, true)),
    }));
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId: message.id }, [
      {
        kind: "message",
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: "call_1",
            response: { content: texts },
            is_error: false,
          },
        ],
      },
    ]);
    const untold = await untoldEnds(conversation, message.id);
    expect(untold.map(({ id }) => id).toSorted()).toEqual([listed, silent].toSorted());
  });

  it("tells a run that produced no file", async () => {
    const sessionId = await createSession();
    const runId = await createRun(sessionId, { status: "failed" });

    expect(await post(sessionId)).toBe(1);
    expect(await notices(sessionId)).toMatchObject([{ runId, status: "failed", files: [] }]);
  });

  it("owes nothing of a run still going, or that no conversation launched", async () => {
    const sessionId = await createSession();
    await createRun(sessionId, { status: "running", completedAt: null });
    await createRun(null);
    expect(await owedRuns({ orgId: ctx.orgId, sessionId })).toEqual([]);
  });

  it("owes nothing to another organization's query", async () => {
    const sessionId = await createSession();
    await createRun(sessionId);
    expect(await post(sessionId, "00000000-0000-0000-0000-000000000000")).toBe(0);
    expect(await notices(sessionId)).toHaveLength(0);
  });

  it("finds the last run of an agent by its name or its full id, whatever its status", async () => {
    const sessionId = await createSession();
    const at = (minute: number) => ({ startedAt: new Date(Date.UTC(2026, 0, 1, 12, minute)) });
    const legal = await seedPackage({ orgId: ctx.orgId, id: "@reconcileorg/legal" });
    await createRun(sessionId, at(1));
    const last = await createRun(sessionId, {
      ...at(3),
      status: "running",
      completedAt: null,
      versionRef: "1.2.0",
    });
    const other = await createRun(sessionId, { ...at(4), packageId: legal.id });
    await createRun(sessionId, at(2));

    const run = {
      id: last,
      packageId,
      spaceId: ctx.defaultSpaceId,
      versionRef: "1.2.0",
      status: "running",
    };
    const conversation = { orgId: ctx.orgId, sessionId };
    expect(await lastAgentRuns(conversation, "writer")).toEqual([run]);
    expect(await lastAgentRuns(conversation, packageId)).toEqual([run]);
    expect(await lastAgentRuns(conversation, "legal")).toMatchObject([{ id: other }]);
    for (const unknown of ["write", "@reconcileorg", "@other/writer", "%"]) {
      expect(await lastAgentRuns(conversation, unknown)).toEqual([]);
    }
  });

  it("finds one run of each agent sharing a name", async () => {
    const sessionId = await createSession();
    const twin = await seedPackage({ orgId: ctx.orgId, id: "@another/writer" });
    const its = await createRun(sessionId, { packageId: twin.id });
    const ours = await createRun(sessionId);
    const found = await lastAgentRuns({ orgId: ctx.orgId, sessionId }, "writer");
    expect(found.map(({ id }) => id)).toEqual([its, ours]);
  });

  describe("inline runs", () => {
    let sessionId: string;
    let minute: number;

    beforeEach(async () => {
      sessionId = await createSession();
      minute = 0;
    });

    /** An inline run, each with a package of its own, later than the ones before it. */
    async function inlineRun(
      display_name: string,
      { previous, ...over }: Partial<RunRow> & { previous?: string } = {},
    ) {
      const { id } = await seedPackage({
        orgId: ctx.orgId,
        id: `@inline/r-${crypto.randomUUID()}`,
        ephemeral: true,
        draftManifest: { display_name },
      });
      const opening = previous
        ? (await db.select().from(runs).where(eq(runs.id, previous)))[0]!
        : undefined;
      return createRun(sessionId, {
        packageId: id,
        agentName: display_name,
        startedAt: new Date(Date.UTC(2026, 0, 1, 12, ++minute)),
        ...(opening && {
          previousRunId: opening.id,
          conversationId: opening.conversationId ?? opening.id,
        }),
        ...over,
      });
    }
    const last = (agent: string) => lastAgentRuns({ orgId: ctx.orgId, sessionId }, agent);
    const packageOf = async (id: string) =>
      (await db.select().from(runs).where(eq(runs.id, id)))[0]!.packageId!;

    it("finds one by its name, with what it was composed of", async () => {
      const id = await inlineRun("Relevé de juin", {
        modelId: "model_a",
        generationConfigOverride: { reasoning_level: "high" },
        connectionOverrides: { "@acme/gmail": ["conn_1"] },
      });
      for (const name of ["Relevé de juin", "relevé de juin", await packageOf(id)]) {
        expect(await last(name)).toEqual([
          {
            id,
            packageId: await packageOf(id),
            spaceId: ctx.defaultSpaceId,
            versionRef: "draft",
            status: "success",
            inline: {
              manifest: { display_name: "Relevé de juin" },
              modelId: "model_a",
              generation: { reasoning_level: "high" },
              connectionOverrides: { "@acme/gmail": ["conn_1"] },
            },
          },
        ]);
      }
      for (const unknown of ["Relevé", (await packageOf(id)).split("/")[1]!, "writer"]) {
        expect(await last(unknown)).toEqual([]);
      }
    });

    it("takes the runs of one name that continue one another for one agent", async () => {
      const opening = await inlineRun("Report");
      const second = await inlineRun("Report", { previous: opening });
      const third = await inlineRun("report", { previous: second });
      const renamed = await inlineRun("Summary", { previous: third });
      expect(await last("Report")).toMatchObject([{ id: third }]);
      expect(await last("Summary")).toMatchObject([{ id: renamed }]);
      // An older run of it names it too.
      expect(await last(await packageOf(opening))).toMatchObject([{ id: third }]);
    });

    it("gives each agent of one name, inline and saved alike", async () => {
      const [first, second] = [await inlineRun("Writer"), await inlineRun("Writer")];
      const saved = await createRun(sessionId);
      const found = await last("writer");
      expect(found.map(({ id }) => id).toSorted()).toEqual([first, second, saved].toSorted());
      expect(found.find(({ id }) => id === saved)).not.toHaveProperty("inline");
      expect(await last(await packageOf(first))).toMatchObject([{ id: first }]);
    });

    it("finds none of another conversation, and says when its details were purged", async () => {
      const id = await inlineRun("Report");
      const elsewhere = await createSession();
      expect(await lastAgentRuns({ orgId: ctx.orgId, sessionId: elsewhere }, "Report")).toEqual([]);
      await db
        .update(packages)
        .set({ draftManifest: {} })
        .where(eq(packages.id, await packageOf(id)));
      expect(await last("Report")).toMatchObject([{ id, inline: { manifest: {} } }]);
    });
  });

  it("finds no run of another conversation or organization", async () => {
    const sessionId = await createSession();
    await createRun(await createSession());
    await createRun(null);
    const conversation = { orgId: ctx.orgId, sessionId };
    expect(await lastAgentRuns(conversation, "writer")).toEqual([]);
    await createRun(sessionId);
    expect(await lastAgentRuns(conversation, "writer")).toHaveLength(1);
    const elsewhere = { orgId: "00000000-0000-0000-0000-000000000000", sessionId };
    expect(await lastAgentRuns(elsewhere, "writer")).toEqual([]);
  });

  it("lists the conversation waiting longest first", async () => {
    const ages = [120_000, 360_000, 240_000];
    const sessions = await Promise.all(ages.map(createSession));
    for (const [i, age] of ages.entries()) {
      await createRun(sessions[i]!, { completedAt: new Date(Date.now() - age) });
    }
    // Its newest end does not count.
    await createRun(sessions[1]!, { completedAt: new Date(Date.now() - 90_000) });
    const listed = await owedConversations(new Date(Date.now() - 60_000));
    expect(listed.map((conversation) => sessions.indexOf(conversation.sessionId))).toEqual([
      1, 2, 0,
    ]);
  });

  it("lists the idle conversations owed a run that ended a while ago", async () => {
    const [idle, busy, fresh] = [
      await createSession(),
      await createSession(),
      await createSession(),
    ];
    const ago = new Date(Date.now() - 120_000);
    await createRun(idle, { completedAt: ago });
    await createRun(idle, { completedAt: ago });
    await createRun(busy, { completedAt: ago });
    await createRun(fresh);
    await seedMessage(ctx, null, busy, { status: "running" });
    expect(await owedConversations(new Date(Date.now() - 60_000))).toEqual([
      { orgId: ctx.orgId, sessionId: idle },
    ]);
  });

  it("lists a conversation for the runs of its current path alone", async () => {
    const sessionId = await createSession();
    const left = await seedMessage(ctx, null, sessionId);
    const shown = await seedMessage(ctx, null, sessionId);
    const completedAt = new Date(Date.now() - 120_000);
    await createRun(sessionId, { completedAt, originRunId: left.id });
    const owed = () => owedConversations(new Date(Date.now() - 60_000));
    expect(await owed()).toEqual([]);
    await createRun(sessionId, { completedAt, originRunId: shown.id });
    expect(await owed()).toEqual([{ orgId: ctx.orgId, sessionId }]);
  });

  describeRequiresPostgres("a notice against a message starting in the gap", () => {
    /**
     * The interleaving itself, driven from a second connection.
     *
     * The test transaction takes the session row's lock — standing in for the
     * message that is about to claim it — and only THEN posts the notice, which waits for that
     * lock. The message then starts inside that window and commits: the notice reads the head
     * again once it holds the lock, and is refused.
     */
    it("cannot interleave a notice with a message that starts mid-write", async () => {
      const sessionId = await createSession();
      const runId = await createRun(sessionId);
      await publishFile(runId, "report.html");
      const message = await seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
        messageSessionId: sessionId,
      });

      let pending: Promise<number> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .select({ id: chatSessions.id })
          .from(chatSessions)
          .where(eq(chatSessions.id, sessionId))
          .limit(1)
          .for("update");

        pending = post(sessionId);
        // Swallow here so a rejection during the window is not an unhandled
        // rejection; the assertion below still sees it.
        void pending.catch(() => {});
        // Let it reach the lock.
        await Bun.sleep(250);

        // The message starts IN THE GAP — this is the whole point of the test.
        await tx
          .update(chatSessions)
          .set({ headRunId: message.id })
          .where(eq(chatSessions.id, sessionId));
      });

      expect(await pending).toBe(0);
      expect(await notices(sessionId)).toHaveLength(0);
    });

    it("posts when no message claims the conversation in the window", async () => {
      // Control for the same harness: identical interleaving, minus the message.
      const sessionId = await createSession();
      const runId = await createRun(sessionId);
      await publishFile(runId, "report.html");

      let pending: Promise<number> | undefined;
      await db.transaction(async (tx) => {
        await tx
          .select({ id: chatSessions.id })
          .from(chatSessions)
          .where(eq(chatSessions.id, sessionId))
          .limit(1)
          .for("update");
        pending = post(sessionId);
        void pending.catch(() => {});
        await Bun.sleep(250);
      });

      expect(await pending).toBe(1);
      expect(await notices(sessionId)).toHaveLength(1);
    });
  });
});
