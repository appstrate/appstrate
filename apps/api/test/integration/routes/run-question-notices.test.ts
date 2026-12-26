// SPDX-License-Identifier: Apache-2.0

/**
 * The notification of a run that waits for an answer (`run_input_required`): what it says, what
 * leaves it unread while the run waits, what reads it, and what takes it away. Whom it is for, over
 * the whole truth table: `services/awaiting-answer.test.ts`. Its locks:
 * `services/run-answer-concurrency.test.ts`.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { chatSessions, notifications, runs, spaceMembers } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { AskedQuestion } from "@appstrate/core/question";
import { claimMessage, releaseMessage } from "../../../src/services/chat-messages/claim.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { deleteEndUser } from "../../../src/services/end-users.ts";
import { removeMember } from "../../../src/services/organizations.ts";
import { recordRunFinished } from "../../../src/services/state/run-reads.ts";
import { deletePackageRuns } from "../../../src/services/state/runs.ts";
import { actingSuite, seedActingAgent, serveScripts } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { authHeaders, memberContext, memberHolding, type TestContext } from "../../helpers/auth.ts";
import { PERIOD, seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { db } from "../../helpers/db.ts";
import { messageClaim, seedConversation } from "../../helpers/message-fixtures.ts";
import { launchInlineRun, runEnded } from "../../helpers/scripted-model.ts";
import { seedApiKey, seedEndUser } from "../../helpers/seed.ts";

const app = getTestApp();
const ANSWER = { answers: [{ choices: ["Monthly"] }] };

interface Notice {
  id: string;
  type: string;
  runId: string | null;
  payload: Record<string, unknown> | null;
  subject: { display_name: string } | null;
  read_at: string | null;
}

describe("the notification of a run that waits for an answer", () => {
  const suite = actingSuite();
  let ctx: TestContext;
  let agentId: string;

  beforeEach(async () => {
    ctx = suite.owner;
    agentId = await seedActingAgent({
      id: `@${ctx.org.slug}/asker`,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      tools: ["ask_user"],
    });
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const send = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = authHeaders(ctx),
  ) =>
    app.request(path, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function launched(response: Response): Promise<string> {
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  async function notices(query = "", headers = authHeaders(ctx)): Promise<Notice[]> {
    const response = await send("GET", `/api/notifications${query}`, undefined, headers);
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: Notice[] }).data;
  }
  const noticeOf = async (runId: string, headers?: Record<string, string>) =>
    (await notices("?type=run_input_required", headers)).find((notice) => notice.runId === runId);
  const kinds = async (query: string) => (await notices(query)).map(({ type }) => type);

  /** A run that ended on a question, and its end recorded as its close does. */
  async function ask(
    overrides: Parameters<typeof seedAskingTurn>[2] = {},
    questions: readonly AskedQuestion[] = [PERIOD],
  ) {
    const run = await seedAskingTurn(ctx, agentId, { versionRef: "1.0.0", ...overrides });
    await recordRunFinished(scope(), run.id, db, questions);
    return run;
  }
  async function endUserHeaders(endUserId: string) {
    const key = await seedApiKey({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      createdBy: ctx.user.id,
      scopes: ["agents:run", "agents:read", "runs:read"],
    });
    return {
      Authorization: `Bearer ${key.rawKey}`,
      "X-Space-Id": ctx.defaultSpaceId,
      "Appstrate-User": endUserId,
    };
  }

  describe("is written as the run ends", () => {
    const ASK = { name: "ask_user", arguments: { questions: [PERIOD, { question: "Since?" }] } };

    it("for the person who launched it, an agent's or an inline run, and for no administrator", async () => {
      serveScripts({ "You are asker": [() => ASK], "Do it inline": [() => ASK] });
      const admin = await memberContext(ctx, "admin");
      const saved = await launched(await send("POST", `/api/agents/${agentId}/run`, { input: {} }));
      const inline = await launchInlineRun(ctx, "Do it inline", {
        dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "*" } },
        integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["ask_user"] } },
      });
      for (const id of [saved, inline]) {
        expect((await runEnded(id)).status).toBe("input_required");
        expect(await noticeOf(id)).toMatchObject({
          type: "run_input_required",
          read_at: null,
          payload: { question: "Which period?", questions_count: 2 },
        });
      }
      expect((await noticeOf(saved))!.payload).toMatchObject({ packageId: agentId });
      expect(await notices("", authHeaders(admin))).toEqual([]);
    });

    it("for the end-user who did, who reads it under their own name alone", async () => {
      serveScripts({ "You are asker": [() => ASK] });
      const endUser = await seedEndUser(scope());
      const headers = await endUserHeaders(endUser.id);
      const id = await launched(
        await send("POST", `/api/agents/${agentId}/run`, { input: {} }, headers),
      );
      expect((await runEnded(id)).endUserId).toBe(endUser.id);
      expect(await noticeOf(id, headers)).toMatchObject({ read_at: null });
      expect(await noticeOf(id)).toBeUndefined();
    });

    it("with its first question cut, and without one when the run recorded none", async () => {
      const long = await ask({}, [{ question: "é".repeat(400) }]);
      expect((await noticeOf(long.id))!.payload).toMatchObject({
        question: "é".repeat(300),
        questions_count: 1,
      });
      const none = await ask({}, []);
      expect((await noticeOf(none.id))!.payload).toMatchObject({
        question: null,
        questions_count: 0,
      });
    });

    it("once, however often its end is recorded", async () => {
      const { id } = await ask();
      await recordRunFinished(scope(), id, db, [PERIOD]);
      expect(await db.$count(notifications, eq(notifications.runId, id))).toBe(1);
    });
  });

  describe("stays unread while the run waits", () => {
    it("when it is read, with every other, or with its run", async () => {
      const { id } = await ask();
      const failed = await seedTurn(ctx, agentId, { status: "failed" });
      await recordRunFinished(scope(), failed.id);
      const all = await send("PUT", "/api/notifications/read-all");
      // The failure alone.
      expect(await all.json()).toEqual({ updated_count: 1 });
      const notice = (await noticeOf(id))!;
      expect((await send("PUT", `/api/notifications/${notice.id}/read`)).status).toBe(204);
      expect((await send("PUT", `/api/runs/${id}/read`)).status).toBe(204);
      expect((await send("PUT", "/api/runs/read-all")).status).toBe(200);
      expect(await kinds("?unread=true")).toEqual(["run_input_required"]);
      const count = await send("GET", "/api/notifications/unread-count");
      expect(await count.json()).toEqual({ count: 1 });
      const across = await send("GET", `/api/orgs/${ctx.orgId}/notifications/unread-count`);
      expect(await across.json()).toEqual({ count: 1 });
    });

    it("when an answer is refused, or its launch is", async () => {
      const { id } = await ask();
      const colleague = authHeaders(await memberContext(ctx, "admin"));
      expect((await send("POST", `/api/runs/${id}/answer`, ANSWER, colleague)).status).toBe(403);
      expect((await send("POST", `/api/runs/${id}/answer`, { answers: [] })).status).toBe(400);
      expect((await noticeOf(id))!.read_at).toBeNull();
    });

    it("but is read like any other by who may no longer run agents there", async () => {
      const reader = await memberHolding(ctx, ["runs:read"]);
      const headers = authHeaders(reader);
      const [one, other] = [
        await ask({ userId: reader.user.id }),
        await ask({ userId: reader.user.id }),
      ];
      const notice = (await noticeOf(one.id, headers))!;
      const read = await send("PUT", `/api/notifications/${notice.id}/read`, undefined, headers);
      expect(read.status).toBe(204);
      expect((await noticeOf(one.id, headers))!.read_at).not.toBeNull();
      const all = await send("PUT", "/api/notifications/read-all", undefined, headers);
      expect(await all.json()).toEqual({ updated_count: 1 });
      expect((await noticeOf(other.id, headers))!.read_at).not.toBeNull();
    });
  });

  describe("is read once the exchange goes on", () => {
    const DOORS: Record<string, (runId: string) => ReturnType<typeof send>> = {
      "an answer": (id) => send("POST", `/api/runs/${id}/answer`, ANSWER),
      "a skip": (id) => send("POST", `/api/runs/${id}/answer`, { skipped: true }),
      "an ordinary continuation": (id) =>
        send("POST", `/api/agents/${agentId}/run`, { input: {}, previous_response_id: id }),
      "an abandon": (id) => send("POST", `/api/runs/${id}/abandon`),
    };
    for (const [door, settle] of Object.entries(DOORS)) {
      it(`by ${door}, alone`, async () => {
        serveScripts({ "Task of": [() => "Done."] });
        const [settled, waiting] = [await ask(), await ask()];
        const response = await settle(settled.id);
        expect(response.ok, await response.clone().text()).toBe(true);
        expect((await noticeOf(settled.id))!.read_at).not.toBeNull();
        expect((await noticeOf(waiting.id))!.read_at).toBeNull();
      });
    }

    it("and keeps that date when the same answer is given again", async () => {
      serveScripts({ "Task of": [() => "Done."] });
      const { id } = await ask();
      const answered = await launched(await send("POST", `/api/runs/${id}/answer`, ANSWER));
      await runEnded(answered);
      const read = (await noticeOf(id))!.read_at;
      expect(read).not.toBeNull();
      await launched(await send("POST", `/api/agents/${agentId}/run`, { rerun_from: answered }));
      expect((await noticeOf(id))!.read_at).toBe(read);
    });

    it("by a message of the chat that goes on from the run, until it is taken back or deleted", async () => {
      const assistant = await assistantOf(ctx);
      const asked = await seedAskingTurn(ctx, assistant.packageId, {
        spaceId: assistant.scope.spaceId,
        versionRef: "draft",
      });
      await recordRunFinished(assistant.scope, asked.id, db, [PERIOD]);
      const readAt = async () =>
        (await db.select().from(notifications).where(eq(notifications.runId, asked.id))).map(
          (notice) => notice.readAt !== null,
        );
      expect(await readAt()).toEqual([false]);
      const chatSessionId = await seedConversation(ctx);
      await db
        .update(chatSessions)
        .set({ headRunId: asked.id })
        .where(eq(chatSessions.id, chatSessionId));
      const read = { spaceId: ctx.defaultSpaceId, restricted: false, headRunId: asked.id };
      const claim = async (headRunId: string) => {
        const message = messageClaim(assistant, {
          chatSessionId,
          read: { ...read, headRunId },
          previousRunId: asked.id,
        });
        expect(await claimMessage(message)).toEqual({ claimed: true });
        return message;
      };
      await releaseMessage(await claim(asked.id), asked.id);
      expect(await readAt()).toEqual([false]);

      const { runId } = await claim(asked.id);
      expect(await readAt()).toEqual([true]);
      // Claimed, and played by no loop.
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, runId));
      // Another version of it is taken back: the first is still an answer.
      await releaseMessage(await claim(runId), runId);
      expect(await readAt()).toEqual([true]);

      await deleteConversation(ctx.orgId, chatSessionId);
      expect(await readAt()).toEqual([false]);
    });

    it("by an abandon, whatever becomes of a conversation that replied to the run", async () => {
      const assistant = await assistantOf(ctx);
      const asked = await seedAskingTurn(ctx, assistant.packageId, {
        spaceId: assistant.scope.spaceId,
        versionRef: "draft",
      });
      await recordRunFinished(assistant.scope, asked.id, db, [PERIOD]);
      const personal = { ...authHeaders(ctx), "X-Space-Id": assistant.scope.spaceId };
      const abandoned = await send("POST", `/api/runs/${asked.id}/abandon`, undefined, personal);
      expect(abandoned.ok, await abandoned.clone().text()).toBe(true);
      const chatSessionId = await seedConversation(ctx);
      await db
        .update(chatSessions)
        .set({ headRunId: asked.id })
        .where(eq(chatSessions.id, chatSessionId));
      const message = messageClaim(assistant, {
        chatSessionId,
        read: { spaceId: ctx.defaultSpaceId, restricted: false, headRunId: asked.id },
        previousRunId: asked.id,
      });
      expect(await claimMessage(message)).toEqual({ claimed: true });
      await deleteConversation(ctx.orgId, chatSessionId);
      const [notice] = await db
        .select()
        .from(notifications)
        .where(eq(notifications.runId, asked.id));
      expect(notice!.readAt).not.toBeNull();
    });
  });

  describe("goes with", () => {
    const left = () =>
      db.$count(
        notifications,
        and(eq(notifications.orgId, ctx.orgId), eq(notifications.type, "run_input_required")),
      );

    it("its run, the member or the end-user it was for", async () => {
      await ask();
      await deletePackageRuns(scope(), agentId);
      expect(await left()).toBe(0);

      const member = await memberContext(ctx, "member", "operator");
      const endUser = await seedEndUser(scope());
      await ask({ userId: member.user.id });
      await ask({ userId: null, endUserId: endUser.id });
      expect(await left()).toBe(2);
      await removeMember(ctx.orgId, member.user.id, {
        userId: ctx.user.id,
        firstPartySession: true,
      });
      expect(await left()).toBe(1);
      await deleteEndUser(scope(), endUser.id);
      expect(await left()).toBe(0);
      // Their runs stay, and wait for nobody who can answer.
      expect(await db.$count(runs, eq(runs.packageId, agentId))).toBe(2);
      expect(await db.$count(spaceMembers, eq(spaceMembers.userId, member.user.id))).toBe(0);
    });

    it("its space", async () => {
      const response = await send("POST", "/api/spaces", { name: "Short-lived" });
      const spaceId = await launched(response);
      const run = await seedAskingTurn(ctx, agentId, { spaceId });
      await recordRunFinished({ orgId: ctx.orgId, spaceId }, run.id, db, [PERIOD]);
      expect(await left()).toBe(1);
      const deleted = await send("DELETE", `/api/spaces/${spaceId}`);
      expect(deleted.ok, await deleted.clone().text()).toBe(true);
      expect(await left()).toBe(0);
    });
  });
});
