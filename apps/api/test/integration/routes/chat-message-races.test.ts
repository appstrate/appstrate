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
import * as transcriptLive from "../../../src/services/transcript-live.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { orgOnlyHeaders, type TestContext } from "../../helpers/auth.ts";
import { chatOf, lastUserText, seedChat, textOf, useChatScript } from "../../helpers/chat.ts";
import { db } from "../../helpers/db.ts";
import {
  messageClaim,
  said,
  seedLaunchedRun,
  seedMessage,
} from "../../helpers/message-fixtures.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { runEnded, seedScriptedModel } from "../../helpers/scripted-model.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";

const watchdog = () =>
  runWatchdogTick({ intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 100 });

describe("messages that race, stop or lose their process", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  const script = useChatScript();

  beforeEach(async () => {
    ({ ctx, chat, id } = await seedChat());
  });
  afterEach(clearTranscriptFault);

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

  /** Launches a message of the platform, whose opening `prepare` comes before. */
  async function launching(prepare: () => Promise<unknown>) {
    const author = (await authorNow(ctx.orgId, ctx.user.id, undefined))!;
    const reachable = author.reachable.map((space) => space.id);
    return launchMessage({
      author,
      chatSessionId: id,
      conversation: openSession(id, ctx.orgId, ctx.user.id, reachable),
      choices: {},
      model: {},
      opening: async () => {
        await prepare();
        return {
          entry: { kind: "step", type: "reprompt", level: "info", data: { text: "Suite." } },
          toldRunIds: [],
        };
      },
    });
  }

  it("answers one of the messages sent at once, the others refused whole", async () => {
    for (const round of ["la première", "la suite"]) {
      const before = (await chat.row(id)) ? (await chat.transcript(id)).length : 0;
      const { requests, open } = script.held();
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
      const opening = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const launch = launching(() => {
        holding.resolve();
        return opening.promise;
      });
      await holding.promise;
      expect(await chat.session(id)).toMatchObject({ generating: true });
      await stop();
      opening.resolve();
      const launched = await launch;
      if (!("started" in launched)) throw new Error("refused");
      await launched.started.ended;
      expect(await runEnded(launched.started.runId)).toMatchObject({ status: "cancelled" });
      expect(requests).toHaveLength(1);
      expect(await chat.session(id)).toMatchObject({ generating: false });
    });

    it("leaves going the agent the message launched", async () => {
      const { entered } = script.held();
      await chat.accepted(id, "lance");
      await entered;
      const agent = await seedLaunchedRun(ctx, id, {
        lastHeartbeatAt: new Date(),
        originRunId: (await chat.row(id))!.headRunId,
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

  it("closes at once a message whose loop could not start, and takes the next one", async () => {
    const { requests } = script(() => "Me revoilà.");
    const live = spyOn(transcriptLive, "openTranscriptLive").mockRejectedValueOnce(
      new Error("no channel"),
    );
    // The database refuses its end once: it is written all the same.
    await failTranscriptInsert("turn_end", "40001", { once: true });
    try {
      expect(await chat.say(id, "bonjour")).toMatchObject({ status: "failed" });
    } finally {
      live.mockRestore();
    }
    expect(await kinds()).toEqual(["user", "turn_end"]);
    expect(requests).toHaveLength(0);
    expect((await chat.say(id, "es-tu là ?")).status).toBe("success");
  });

  describe("a process that dies", () => {
    /** A message whose process died as soon as it had claimed the conversation. */
    async function claimed(headRunId: string): Promise<string> {
      const claim = messageClaim(await assistantOf(ctx), {
        chatSessionId: id,
        read: { spaceId: null, restricted: false, headRunId },
      });
      expect(await claimMessage(claim)).toEqual({ claimed: true });
      return claim.runId;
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
      const dead = await seedMessage(ctx, null, id, {
        status: "running",
        previousRunId: first.id,
        entries: [said("user", "compte"), said("assistant", "Un, deux")],
      });
      // The end of a run that message was opened on is owed until a message has told it.
      const told = await seedLaunchedRun(ctx, id, {
        status: "success",
        completedAt: new Date(Date.now() - 60_000),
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
          data: { finish_reason: "error", model_label: "Test" },
        });
      });
    }

    it("is what the drain of the process waits for, as for any run it hosts", async () => {
      const before = getInFlightCount();
      const { entered, open } = script.held();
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
    for (const [what, category, code, withdraw] of [
      [
        "the model",
        "invalid_request",
        "no_enabled_model",
        async () => remove(`/api/models/${(await db.select().from(orgModels))[0]!.id}`),
      ],
      [
        "its connection",
        "credential_unavailable",
        "model_credential_required",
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
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code });
        expect((await chat.row(id))!.headRunId).toBe(first.id);
        expect(piChatConcurrencyStats().active).toBe(0);
        await seedScriptedModel(ctx.orgId, "another");
        script(() => "Me revoilà.");
        expect((await chat.say(id, "encore")).status).toBe("success");
      });
    }
  });

  it("stops and writes nothing more once its run was closed elsewhere", async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    script(async () => {
      entered.resolve();
      await gate.promise;
      return { name: "note", arguments: { content: "Trop tard." } };
    });
    const runId = await chat.accepted(id, "bonjour");
    await entered.promise;
    await synthesiseFinalize(runId, { status: "failed", error: { message: "Lost" } });
    const closed = await kinds();
    expect(closed).toEqual(["user", "turn_end"]);
    const [errors, warnings] = [spyOn(logger, "error"), spyOn(logger, "warn")];
    try {
      gate.resolve();
      await waitUntil("its seat", async () => piChatConcurrencyStats().active === 0);
      expect(errors.mock.calls).toEqual([]);
      // It was stopped: its next request, refused for a closed run, would end it on a model error.
      expect(warnings.mock.calls.map(([said]) => said)).not.toContain(
        "chat turn failed on a model error",
      );
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
    expect(await kinds()).toEqual(closed);
    expect(await runEnded(runId)).toMatchObject({ status: "failed" });
  });

  it("deleted with its conversation, leaves no row, no seat and no answer", async () => {
    const { requests, entered } = script.held();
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
    const launch = launching(() => deleteConversation(ctx.orgId, id));
    // As one deleted before the turn was taken.
    await expect(launch).rejects.toMatchObject({ status: 409, code: "chat_turn_scope_changed" });
    expect(requests).toHaveLength(1);
    expect(await messages()).toEqual([]);
    expect(piChatConcurrencyStats().active).toBe(0);
  });

  it("ends without an error when its run is already gone", async () => {
    const { entered, open } = script.held();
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
