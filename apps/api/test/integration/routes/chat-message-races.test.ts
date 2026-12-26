// SPDX-License-Identifier: Apache-2.0

/**
 * What happens to a conversation when its messages race, are stopped, or lose their process: one
 * message at a time, and nothing lost nor doubled. The claim alone is `chat-message-claim.test.ts`,
 * a race with a message the platform opens `chat-message-wake.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import {
  chatSessions,
  modelProviderCredentials,
  orgModels,
  runs,
  transcriptEntries,
} from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { finalizeOrphanedRuns } from "../../../src/lib/boot.ts";
import { logger } from "../../../src/lib/logger.ts";
import { authorNow } from "../../../src/services/chat-messages/author.ts";
import { claimMessage } from "../../../src/services/chat-messages/claim.ts";
import { openSession } from "../../../src/services/chat-messages/conversation.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { launchMessage } from "../../../src/services/chat-messages/launch.ts";
import {
  acquirePiChatSlot,
  piChatConcurrencyStats,
} from "../../../src/services/chat-messages/seats.ts";
import { sweepOwedConversations } from "../../../src/services/chat-messages/wake.ts";
import { synthesiseFinalize } from "../../../src/services/run-event-ingestion.ts";
import { finalizeCutRun } from "../../../src/services/run-loop/platform-stop.ts";
import { getInFlightCount } from "../../../src/services/run-tracker.ts";
import { runWatchdogTick } from "../../../src/services/run-watchdog.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { createTestContext, orgOnlyHeaders, type TestContext } from "../../helpers/auth.ts";
import { chatOf, lastUserText, scriptChat, textOf } from "../../helpers/chat.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { hang, runEnded, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { seedRun } from "../../helpers/seed.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";

const watchdog = () =>
  runWatchdogTick({ intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 100 });

describe("messages that race, stop or lose their process", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let restore: () => void;

  function script(...args: Parameters<typeof scriptChat>) {
    restore();
    const scripted = scriptChat(...args);
    restore = scripted.restore;
    return scripted;
  }

  beforeEach(async () => {
    restore = () => {};
    await truncateAll();
    ctx = await createTestContext();
    chat = chatOf(ctx);
    await seedScriptedModel(ctx.orgId);
    await assistantOf(ctx);
    id = chat.newId();
  });
  afterEach(async () => {
    restore();
    await clearTranscriptFault();
  });

  const messages = () => db.select().from(runs).where(eq(runs.messageSessionId, id));
  const kinds = async () =>
    (await chat.transcript(id)).map((entry) => (entry.kind === "step" ? entry.type : entry.role));
  /** The message's process has been gone for longer than the watchdog waits. */
  const silence = (runId: string) =>
    db
      .update(runs)
      .set({ lastHeartbeatAt: new Date(Date.now() - 120_000) })
      .where(eq(runs.id, runId));
  const stop = () => chat.request(`/sessions/${id}/stop`, "POST");

  /** A model that holds its first answer until `open()`. */
  function heldModel() {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const scripted = script(async (_request, signal) => {
      entered.resolve();
      await Promise.race([gate.promise, hang(signal)]);
      return "Fait.";
    });
    return { ...scripted, entered: entered.promise, open: () => gate.resolve() };
  }

  it("answers one of the messages sent at once, the others refused whole", async () => {
    for (const round of ["la première", "la suite"]) {
      const before = (await chat.row(id)) ? (await chat.transcript(id)).length : 0;
      const { requests, open } = heldModel();
      const responses = await Promise.all(
        Array.from({ length: 5 }, (_, i) => chat.send(id, `${round} ${i}`)),
      );
      expect(responses.map(({ status }) => status).toSorted()).toEqual([202, 409, 409, 409, 409]);
      for (const response of responses.filter(({ status }) => status === 409)) {
        expect(await response.json()).toMatchObject({ code: "chat_turn_in_flight" });
      }
      open();
      const sent = responses.findIndex(({ status }) => status === 202);
      const { turn_id } = (await responses[sent]!.json()) as { turn_id: string };
      expect(await chat.ended(id)).toMatchObject({ id: turn_id, status: "success" });
      const added = (await chat.transcript(id)).slice(before);
      expect(added.map((entry) => entry.turn_id)).toEqual([turn_id, turn_id, turn_id]);
      expect(added[0]).toMatchObject({ parts: [{ content: `${round} ${sent}` }] });
      expect(requests).toHaveLength(1);
    }
    expect(await messages()).toHaveLength(2);
  });

  describe("a stop", () => {
    it("keeps what was written and ends the message, whose conversation goes on", async () => {
      const started = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      script(({ messages: sent }) => {
        if (lastUserText({ messages: sent }).endsWith("et alors ?")) return "Voilà.";
        // One piece of text, then nothing more.
        const chunk = {
          id: "c",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "Je com" } }],
        };
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
            started.resolve(controller);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      await chat.accepted(id, "raconte");
      const provider = await started.promise;
      await Bun.sleep(50);
      expect((await stop()).status).toBeLessThan(300);
      expect(await chat.ended(id)).toMatchObject({ status: "cancelled" });
      const entries = await chat.transcript(id);
      expect(entries[1]).toMatchObject({ role: "assistant", parts: [{ content: "Je com" }] });
      expect(entries.at(-1)).toMatchObject({ data: { finish_reason: "cancelled" } });
      expect(await chat.session(id)).toMatchObject({ generating: false });
      expect((await chat.say(id, "et alors ?")).status).toBe("success");
      // The proxy reads the generation to its end, whoever stopped listening to it.
      provider.close();
    });

    it("reaches a message that has not stored its first entry", async () => {
      const { requests } = script(() => "Trop tard.");
      await chat.say(id, "bonjour");
      const author = (await authorNow(ctx.orgId, ctx.user.id, undefined))!;
      const opening = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const launching = launchMessage({
        author,
        chatSessionId: id,
        conversation: openSession(
          id,
          ctx.orgId,
          ctx.user.id,
          author.reachable.map((space) => space.id),
        ),
        choices: {},
        model: {},
        opening: async () => {
          holding.resolve();
          await opening.promise;
          return {
            entry: { kind: "step", type: "reprompt", level: "info", data: { text: "Suite." } },
            toldRunIds: [],
          };
        },
      });
      await holding.promise;
      expect(await chat.session(id)).toMatchObject({ generating: true });
      await stop();
      opening.resolve();
      const launched = await launching;
      if (!("started" in launched)) throw new Error("refused");
      await launched.started.ended;
      expect(await runEnded(launched.started.runId)).toMatchObject({ status: "cancelled" });
      expect(requests).toHaveLength(1);
      expect(await chat.session(id)).toMatchObject({ generating: false });
    });

    it("leaves going the agent the message launched", async () => {
      const { entered } = heldModel();
      await chat.accepted(id, "lance");
      await entered;
      const agent = await seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
        lastHeartbeatAt: new Date(),
        originChatSessionId: id,
        originRunId: (await chat.row(id))!.headRunId,
        chatEndOwed: true,
      });
      await stop();
      expect(await chat.ended(id)).toMatchObject({ status: "cancelled" });
      await watchdog();
      const [row] = await db.select().from(runs).where(eq(runs.id, agent.id));
      expect(row!.status).toBe("running");
    });

    it("does nothing in a conversation that answers nothing", async () => {
      script(() => "Oui.");
      await chat.say(id, "bonjour");
      expect((await stop()).status).toBeLessThan(300);
      expect(await chat.ended(id)).toMatchObject({ status: "success" });
    });
  });

  describe("a process that dies", () => {
    /** A message whose process died as soon as it had claimed the conversation. */
    async function claimed(headRunId: string): Promise<string> {
      const assistant = await assistantOf(ctx);
      const runId = prefixedId("run");
      expect(
        await claimMessage({
          runId,
          scope: assistant.scope,
          userId: ctx.user.id,
          chatSessionId: id,
          read: { spaceId: null, restricted: false, headRunId },
          previousRunId: headRunId,
          entries: [],
          packageId: assistant.packageId,
          agentScope: null,
          agentName: null,
          model: { modelSource: "org", modelLabel: "scripted" },
          ceiling: { permissions: null, spaceIds: null, chatSessionId: id },
          choices: {},
        }),
      ).toMatchObject({ claimed: true });
      return runId;
    }

    it("before the first entry leaves a conversation the watchdog frees, with nothing in it", async () => {
      const { requests } = script(() => "Me revoilà.");
      const first = await chat.say(id, "bonjour");
      const runId = await claimed(first.id);
      expect((await chat.send(id, "es-tu là ?")).status).toBe(409);
      expect(await watchdog()).toBe(0);
      await silence(runId);
      expect(await watchdog()).toBe(1);
      expect(await runEnded(runId)).toMatchObject({ status: "failed" });

      await chat.say(id, "es-tu là ?");
      expect(requests[1]!.messages.map(({ role }) => role)).toEqual([
        "system",
        "user",
        "assistant",
        "user",
      ]);
    });

    it("mid-message keeps what is stored, closes it once, and the conversation goes on", async () => {
      const { requests } = script(() => "Reprenons.");
      const first = await chat.say(id, "bonjour");
      const dead = await seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
        messageSessionId: id,
        previousRunId: first.id,
        messageChoices: {},
      });
      const at = { orgId: ctx.orgId, runId: dead.id, chatSessionId: id, turnId: dead.id };
      const stored: TranscriptEntryBody[] = [
        { kind: "message", role: "user", parts: [{ type: "text", content: "compte" }] },
        { kind: "message", role: "assistant", parts: [{ type: "text", content: "Un, deux" }] },
      ];
      await db
        .insert(transcriptEntries)
        .values(stored.map((entry) => ({ ...at, kind: entry.kind, entry })));
      await db.update(chatSessions).set({ headRunId: dead.id }).where(eq(chatSessions.id, id));
      // The end of a run that message was opened on is owed until a message has told it.
      const told = await seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
        completedAt: new Date(Date.now() - 60_000),
        originChatSessionId: id,
        chatEndOwed: true,
      });
      await sweepOwedConversations();
      expect(requests).toHaveLength(1);

      await silence(dead.id);
      expect(await watchdog()).toBe(1);
      expect((await kinds()).slice(3)).toEqual(["user", "assistant", "turn_end"]);
      expect((await chat.transcript(id)).at(-1)).toMatchObject({
        turn_id: dead.id,
        data: { finish_reason: "error" },
      });
      await sweepOwedConversations();
      await chat.ended(id);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.messages.map(textOf).join("\n")).toContain("Un, deux");
      expect(lastUserText(requests[1]!)).toContain(told.id);
      expect(await watchdog()).toBe(0);
    });

    for (const [door, end] of [
      ["the watchdog", watchdog],
      ["the orphan pass of a boot", finalizeOrphanedRuns],
      ["a stop of the platform", (runId: string) => finalizeCutRun(runId, "Stopped")],
    ] as const) {
      it(`has ${door} say its end in the conversation, once, and only what its loop did not`, async () => {
        script(() => "Oui.");
        const first = await chat.say(id, "bonjour");
        await silence(first.id);
        await end(first.id);
        expect(await kinds()).toEqual(["user", "assistant", "turn_end"]);

        const runId = await claimed(first.id);
        await silence(runId);
        await end(runId);
        await end(runId);
        expect((await kinds()).slice(3)).toEqual(["turn_end"]);
        expect((await chat.transcript(id)).at(-1)).toMatchObject({
          turn_id: runId,
          data: { finish_reason: "error", model_label: "scripted" },
        });
      });
    }

    it("is what the drain of the process waits for, as for any run it hosts", async () => {
      const before = getInFlightCount();
      const { entered, open } = heldModel();
      await chat.accepted(id, "bonjour");
      await entered;
      expect(getInFlightCount()).toBe(before + 1);
      open();
      await chat.ended(id);
      await waitUntil("its release", async () => getInFlightCount() === before);
    });
  });

  describe("whose model is withdrawn while it answers", () => {
    const remove = async (path: string) => {
      const response = await getTestApp().request(path, {
        method: "DELETE",
        headers: orgOnlyHeaders(ctx),
      });
      expect(response.ok, await response.text()).toBe(true);
    };
    for (const [what, category, status, withdraw] of [
      [
        "the model",
        "invalid_request",
        400,
        async () => remove(`/api/models/${(await db.select().from(orgModels))[0]!.id}`),
      ],
      [
        "its connection",
        "credential_unavailable",
        409,
        async () => {
          const [connection] = await db.select().from(modelProviderCredentials);
          await remove(`/api/model-provider-credentials/${connection!.id}`);
        },
      ],
    ] as const) {
      it(`${what}: asks it nothing more and says why, and the next one goes on with another`, async () => {
        const { requests } = script(async () => {
          await withdraw();
          return { name: "get_me", arguments: {} };
        });
        const first = await chat.say(id, "bonjour");
        expect(first).toMatchObject({
          status: "failed",
          error: expect.stringContaining(category),
        });
        expect(requests).toHaveLength(1);
        expect((await kinds()).slice(-2)).toEqual(["error", "turn_end"]);
        const refused = await chat.send(id, "encore");
        expect(refused.status).toBe(status);
        expect((await chat.row(id))!.headRunId).toBe(first.id);
        expect(piChatConcurrencyStats().active).toBe(0);
        await seedScriptedModel(ctx.orgId, "another");
        script(() => "Me revoilà.");
        expect((await chat.say(id, "encore")).status).toBe("success");
      });
    }
  });

  it("writes nothing more once its run was closed elsewhere", async () => {
    const { entered, open } = heldModel();
    const runId = await chat.accepted(id, "bonjour");
    await entered;
    await synthesiseFinalize(runId, { status: "failed", error: { message: "Lost" } });
    const closed = await kinds();
    expect(closed).toEqual(["user", "turn_end"]);
    open();
    await waitUntil("its seat", async () => piChatConcurrencyStats().active === 0);
    expect(await kinds()).toEqual(closed);
    expect(await runEnded(runId)).toMatchObject({ status: "failed" });
  });

  it("deleted with its conversation, leaves no row, no seat and no answer", async () => {
    const { requests, entered } = heldModel();
    const runId = await chat.accepted(id, "bonjour");
    await entered;
    expect((await chat.request(`/sessions/${id}`, "DELETE")).status).toBe(204);
    await waitUntil("its seat", async () => piChatConcurrencyStats().active === 0);
    expect(await chat.row(id)).toBeUndefined();
    expect(await db.select().from(runs).where(eq(runs.id, runId))).toEqual([]);
    expect(await db.select().from(transcriptEntries)).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("deleted with its conversation before its first entry, is refused as one sent too late", async () => {
    const { requests } = script(() => "Trop tard.");
    await chat.say(id, "bonjour");
    const author = (await authorNow(ctx.orgId, ctx.user.id, undefined))!;
    const reachable = author.reachable.map((space) => space.id);
    const launching = launchMessage({
      author,
      chatSessionId: id,
      conversation: openSession(id, ctx.orgId, ctx.user.id, reachable),
      choices: {},
      model: {},
      opening: async () => {
        await deleteConversation(ctx.orgId, id);
        return {
          entry: { kind: "step", type: "reprompt", level: "info", data: { text: "Suite." } },
          toldRunIds: [],
        };
      },
    });
    // As one deleted before the turn was taken.
    await expect(launching).rejects.toMatchObject({ status: 409, code: "chat_turn_scope_changed" });
    expect(requests).toHaveLength(1);
    expect(await messages()).toEqual([]);
    expect(piChatConcurrencyStats().active).toBe(0);
  });

  it("ends without an error when its run is already gone", async () => {
    const { entered, open } = heldModel();
    const runId = await chat.accepted(id, "bonjour");
    await entered;
    // Another process deleted it: this one is not told to stop.
    await db.delete(runs).where(eq(runs.id, runId));
    await db.delete(chatSessions).where(eq(chatSessions.id, id));
    const errors = spyOn(logger, "error");
    try {
      open();
      await waitUntil("its seat", async () => piChatConcurrencyStats().active === 0);
      expect(errors.mock.calls).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it("refused by the store of its first entry, leaves the conversation as it was", async () => {
    script(() => "Oui.");
    const first = await chat.say(id, "bonjour");
    await failTranscriptInsert("introuvable", "23514");
    const held = piChatConcurrencyStats().active;
    expect((await chat.send(id, "introuvable")).status).toBe(500);
    await clearTranscriptFault();
    expect((await chat.row(id))!.headRunId).toBe(first.id);
    expect(await messages()).toHaveLength(1);
    expect(piChatConcurrencyStats().active).toBe(held);
    const seat = acquirePiChatSlot();
    seat!.release();
    expect((await chat.say(id, "encore")).previousRunId).toBe(first.id);
  });
});
