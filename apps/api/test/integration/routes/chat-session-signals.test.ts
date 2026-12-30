// SPDX-License-Identifier: Apache-2.0

/**
 * `chat_session_update` SSE fan-out.
 *
 * A write to a conversation publishes a signal-only NOTIFY
 * (`@appstrate/db/conversation-signal`) and the realtime service fans it out to SSE
 * subscribers gated on org + EXACT owner match — chat sessions are strictly
 * user-owned, so another member of the same org must never receive the frame.
 * Exercises the real path end-to-end: notifySessionUpdate → PG NOTIFY →
 * LISTEN dispatch → SSE stream frame.
 */

import { describe, expect, it, beforeEach, beforeAll } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedTurn } from "../../helpers/conversation-fixtures.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { seedRun } from "../../helpers/seed.ts";
import { emitEvent } from "../../../src/lib/modules/module-loader.ts";
import { collectSSEEvents } from "../../helpers/sse.ts";
import { initRealtime } from "../../../src/services/realtime.ts";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";
import { chatSessions, runReads } from "@appstrate/db/schema";
import { chatOf, useChatScript } from "../../helpers/chat.ts";
import { seedScriptedModel } from "../../helpers/scripted-model.ts";
import { setDefaultModel } from "../../../src/services/org-models.ts";
import { waitForRunPipelineSettled } from "../../helpers/run-connection-fixtures.ts";

const app = getTestApp();

/** Let the PG LISTEN dispatcher register/deliver. */
const wait = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function openStream(ctx: TestContext): Promise<Response> {
  const res = await app.request(
    `/api/realtime/runs?orgId=${ctx.orgId}&spaceId=${ctx.defaultSpaceId}`,
    { headers: { Cookie: ctx.cookie, Accept: "text/event-stream" } },
  );
  expect(res.status).toBe(200);
  return res;
}

async function createSession(ctx: TestContext): Promise<{ id: string; userId: string }> {
  const res = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions`, {
    method: "POST",
    headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  return { id, userId: ctx.user.id };
}

describe("chat_session_update SSE fan-out", () => {
  let ctx: TestContext;
  const script = useChatScript();

  beforeAll(async () => {
    await initRealtime();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatsse" });
  });

  it("delivers the frame to the owner's SSE subscription", async () => {
    const session = await createSession(ctx);
    const res = await openStream(ctx);
    await wait();

    await notifySessionUpdate(session.id, ctx.orgId, session.userId);

    const events = await collectSSEEvents(res.body!, 1, {
      timeoutMs: 3000,
      ignoreEvents: ["ping"],
    });
    const frame = events.find((e) => e.event === "chat_session_update");
    expect(frame).toBeDefined();
    const data = JSON.parse(frame!.data) as { sessionId: string; userId: string };
    expect(data.sessionId).toBe(session.id);
    expect(data.userId).toBe(session.userId);
  });

  it("signals the owner when the skills PATCH writes the row", async () => {
    const session = await createSession(ctx);
    const res = await openStream(ctx);
    await wait();

    const patched = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${session.id}/skills`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ pins: ["@acme/a"] }),
    });
    expect(patched.status).toBe(200);

    const events = await collectSSEEvents(res.body!, 1, {
      timeoutMs: 3000,
      ignoreEvents: ["ping"],
    });
    const frame = events.find((e) => e.event === "chat_session_update");
    expect((JSON.parse(frame!.data) as { sessionId: string }).sessionId).toBe(session.id);
  });

  it("signals the start of a run the conversation launched, and of no other run", async () => {
    const session = await createSession(ctx);
    const run = (originChatSessionId: string | null) =>
      seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
        originChatSessionId,
      });
    const runs = [await run(null), await run(session.id)];
    const res = await openStream(ctx);
    await wait();

    for (const { id } of runs) {
      await emitEvent("onRunStatusChange", {
        orgId: ctx.orgId,
        runId: id,
        packageId: null,
        spaceId: ctx.defaultSpaceId,
        status: "started",
      });
    }

    const signals = await collectSSEEvents(res.body!, 1, {
      timeoutMs: 3000,
      ignoreEvents: ["ping", "run_update"],
    });
    expect(signals.map(({ event }) => event)).toEqual(["chat_session_update"]);
    expect((JSON.parse(signals[0]!.data) as { sessionId: string }).sessionId).toBe(session.id);
  });

  it("signals a message once when it starts, and once when it ends", async () => {
    // Every frame is a refetch of the conversation list on each of the owner's open pages: the
    // claim and the stored words are one change as far as the list is concerned.
    await seedScriptedModel(ctx.orgId);
    const session = await createSession(ctx);
    const named = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${session.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Named" }),
    });
    expect(named.ok).toBe(true);
    const { open } = script.held();
    const chat = chatOf(ctx);
    /** How many signals the owner's page gets from `act`: asking for one too many is the count. */
    const signalled = async (act: () => Promise<unknown>) => {
      const res = await openStream(ctx);
      await wait();
      await act();
      return collectSSEEvents(res.body!, 2, { timeoutMs: 800, ignoreEvents: ["ping"] }).then(
        () => "more",
        (err: Error) => err.message,
      );
    };
    expect(await signalled(() => chat.accepted(session.id, "hello"))).toContain("collected 1/2");
    const ended = signalled(async () => {
      open();
      await chat.ended(session.id);
    });
    expect(await ended).toContain("collected 1/2");
  });

  it("signals a conversation with an agent at each change of its row, to its person alone", async () => {
    await setDefaultModel(ctx.orgId, await seedScriptedModel(ctx.orgId));
    script(() => "Done.");
    const agent = await seedServedAgent(ctx, "agent", {
      fields: {},
      _meta: { "dev.appstrate/interaction": { message: {} } },
    });
    const reader = await memberContext(ctx, "admin");
    const recipient = (runId: string, who: TestContext) => ({
      runId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      recipientType: "user" as const,
      recipientId: who.user.id,
    });
    const talk = async (who = ctx) => {
      const opener = await seedTurn(ctx, agent);
      const last = await seedTurn(ctx, agent, { previous: opener });
      const [row] = await db
        .insert(chatSessions)
        .values({
          id: mintSessionId(),
          orgId: ctx.orgId,
          userId: who.user.id,
          spaceId: ctx.defaultSpaceId,
          exchangeId: opener.id,
          headRunId: last.id,
        })
        .returning();
      await db.insert(runReads).values([recipient(opener.id, ctx), recipient(last.id, ctx)]);
      return { id: row!.id, last };
    };
    const [one, two, three] = [await talk(), await talk(), await talk()];
    const theirs = await talk(reader);
    const alone = await seedTurn(ctx, agent);
    await db
      .insert(runReads)
      .values([
        recipient(alone.id, ctx),
        recipient(one.last.id, reader),
        recipient(two.last.id, reader),
      ]);

    const call = async (method: string, path: string, body?: object, who = ctx) => {
      const res = await app.request(path, {
        method,
        headers: { ...authHeaders(who), "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      expect(res.status, await res.clone().text()).toBeLessThan(300);
    };
    /** The conversations the page of `who` is told of by `act`: those before a last signal. */
    const told = async (act: () => Promise<unknown>, who = ctx) => {
      const res = await openStream(who);
      await wait();
      await act();
      await wait();
      notifySessionUpdate("chs_last", ctx.orgId, who.user.id);
      const idOf = ({ data }: { data: string }) =>
        (JSON.parse(data) as { sessionId: string }).sessionId;
      const events = await collectSSEEvents(res.body!, Infinity, {
        timeoutMs: 3000,
        ignoreEvents: ["ping", "run_update"],
        until: (event) => idOf(event) === "chs_last",
      });
      return events.map(idOf).slice(0, -1).toSorted();
    };
    const read = (run: { id: string }, who = ctx) =>
      call("PUT", `/api/runs/${run.id}/read`, undefined, who);

    expect(await told(() => read(one.last, reader))).toEqual([]);
    expect(await told(() => read(two.last, reader), reader)).toEqual([]);
    // Two runs read at once, the last and the one before it: one signal.
    expect(await told(() => read(one.last))).toEqual([one.id]);
    expect(await told(() => read(one.last))).toEqual([]);
    expect(await told(() => read(alone))).toEqual([]);
    // Two conversations read from at once: one signal, naming either.
    const all = await told(() => call("PUT", "/api/runs/read-all"));
    expect(all).toHaveLength(1);
    expect([two.id, three.id]).toContain(all[0]!);
    const sessions = `/api/orgs/${ctx.orgId}/chat/sessions`;
    const rename = () => call("PATCH", `${sessions}/${one.id}`, { title: "Invoices" });
    expect(await told(rename)).toEqual([one.id]);
    // A reply, then the end of its run.
    const replied = await told(async () => {
      const body = { message: { text: "Go on" }, previous_response_id: one.last.id };
      await call("POST", `/api/agents/${agent}/run`, body);
      await waitForRunPipelineSettled();
    });
    expect(replied).toEqual([one.id, one.id]);
    // Opened by its first message, then taken out of the chat.
    const four = mintSessionId();
    const opened = await told(async () => {
      const body = { message: { text: "Hello" }, previous_response_id: one.last.id };
      await call("POST", `/api/agents/${agent}/run`, { ...body, agent_conversation_id: four });
      await waitForRunPipelineSettled();
    });
    expect(opened).toEqual([four, four]);
    expect(await told(() => call("DELETE", `${sessions}/${four}`))).toEqual([four]);
    // Several deleted at once: one signal for each person, naming any of theirs.
    let toReader: string[] = [];
    const deleted = await told(async () => {
      const remove = () => call("DELETE", `/api/agents/${agent}/runs`);
      toReader = await told(remove, reader);
    });
    expect(toReader).toEqual([theirs.id]);
    expect(deleted).toHaveLength(1);
    expect([one.id, two.id, three.id]).toContain(deleted[0]!);
  });

  it("never delivers another user's session frame (exact-owner gate)", async () => {
    const session = await createSession(ctx);
    const res = await openStream(ctx);
    await wait();

    // A frame owned by someone else in the org, then the subscriber's own —
    // dispatch is ordered, so receiving ONLY the second proves the first was
    // filtered rather than still in flight.
    await notifySessionUpdate("chs_foreign", ctx.orgId, "someone-else");
    await notifySessionUpdate(session.id, ctx.orgId, session.userId);

    const events = await collectSSEEvents(res.body!, 1, {
      timeoutMs: 3000,
      ignoreEvents: ["ping"],
    });
    const chatFrames = events.filter((e) => e.event === "chat_session_update");
    expect(chatFrames).toHaveLength(1);
    expect((JSON.parse(chatFrames[0]!.data) as { sessionId: string }).sessionId).toBe(session.id);
  });

  it("never delivers frames across organizations", async () => {
    const other = await createTestContext({ orgSlug: "chatsse-other" });
    const session = await createSession(ctx);
    const res = await openStream(other);
    await wait();

    // Cross-org frame (even for the SAME user id) must be filtered; the
    // subscriber's own-org frame proves delivery still works.
    await notifySessionUpdate(session.id, ctx.orgId, other.user.id);
    const ownSession = await createSession(other);
    await notifySessionUpdate(ownSession.id, other.orgId, other.user.id);

    const events = await collectSSEEvents(res.body!, 1, {
      timeoutMs: 3000,
      ignoreEvents: ["ping"],
    });
    const chatFrames = events.filter((e) => e.event === "chat_session_update");
    expect(chatFrames).toHaveLength(1);
    expect((JSON.parse(chatFrames[0]!.data) as { sessionId: string }).sessionId).toBe(
      ownSession.id,
    );
  });
});
