// SPDX-License-Identifier: Apache-2.0

/**
 * A question of the assistant (`ask_user`): the message ends on it, and the next one opens on what
 * the person answered, once. The platform is the real one; only the model provider is scripted.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { assistantProposals, packages, runs } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID, platformToolName } from "@appstrate/core/integration";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { finalizeOrphanedRuns } from "../../../src/lib/boot.ts";
import { refuseProposal } from "../../../src/services/assistant/proposals.ts";
import { authorNow } from "../../../src/services/chat-messages/author.ts";
import { openSession } from "../../../src/services/chat-messages/conversation.ts";
import { launchMessage, type PersonOpening } from "../../../src/services/chat-messages/launch.ts";
import { answerEntry, ASK_USER_DESCRIPTION } from "../../../src/services/chat-messages/question.ts";
import { postOwedNotices } from "../../../src/services/chat-messages/owed-runs.ts";
import {
  sweepOwedConversations,
  wakeConversation,
} from "../../../src/services/chat-messages/wake.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { runGateStats } from "../../../src/services/run-loop/run-gate.ts";
import { runWatchdogTick } from "../../../src/services/run-watchdog.ts";
import { triggerScheduledRun } from "../../../src/services/scheduler.ts";
import { seedActingAgent } from "../../helpers/acting-agent.ts";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf } from "../../helpers/assistant.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  chatOf,
  lastUserText,
  messageOf,
  platformTextOf,
  scriptChat,
  systemTextOf,
  textOf,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedMessage } from "../../helpers/message-fixtures.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import {
  hang,
  launchInlineRun,
  runEnded,
  seedScriptedModel,
} from "../../helpers/scripted-model.ts";
import { seedApiKey, seedRun, seedSchedule } from "../../helpers/seed.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";

const COUNTRY = {
  question: "Quel pays ?",
  choices: [{ label: "France", help: "TVA à 20 %" }, { label: "Canada" }],
};
const TEAMS = {
  question: "Quelles équipes ?",
  choices: [{ label: "Ventes" }, { label: "Compta" }],
  multiple: true,
};
const ask = (...questions: Record<string, unknown>[]) => ({
  name: "ask_user",
  arguments: { questions },
});

const toolNames = (request: ModelRequest) =>
  (request.tools ?? []).map((tool) => tool.function.name);

/** The responses among `entries`, as they are served. */
const responsesIn = (entries: readonly PublicTranscriptEntry[]) =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "tool" ? entry.parts : [],
  );

/** The answer a message opens on. */
const answerIn = (entries: readonly PublicTranscriptEntry[]) =>
  responsesIn(entries).find((part) => part.name === "ask_user");

describe("a question of the assistant", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let restore: () => void;
  let uninstall: () => void;

  function script(...args: Parameters<typeof scriptChat>) {
    restore();
    const scripted = scriptChat(...args);
    restore = scripted.restore;
    return scripted;
  }

  beforeEach(async () => {
    restore = () => {};
    await truncateAll();
    uninstall = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext();
    chat = chatOf(ctx);
    await defaultModel.setDefault(ctx.orgId, await seedScriptedModel(ctx.orgId));
    await assistantOf(ctx);
    id = chat.newId();
  });
  afterEach(async () => {
    restore();
    uninstall();
    await clearTranscriptFault();
  });

  const messages = () => db.select().from(runs).where(eq(runs.messageSessionId, id));
  const entriesOf = async (turnId: string) =>
    (await chat.transcript(id)).filter((entry) => entry.turn_id === turnId);
  /** The question the message `turnId` ended on, as a screen names it to answer. */
  async function questionOf(turnId: string) {
    for (const entry of await entriesOf(turnId)) {
      if (entry.kind !== "message" || entry.role !== "assistant") continue;
      for (const part of entry.parts) {
        if (part.type === "tool_call" && part.question)
          return { turn_id: turnId, call_id: part.id };
      }
    }
    throw new Error(`${turnId} asked nothing`);
  }
  /** A message that ends on `questions`, those after it answered with "Bien.". */
  async function asked(...questions: Record<string, unknown>[]) {
    let first = true;
    const scripted = script(() => {
      if (!first) return "Bien.";
      first = false;
      return ask(...questions);
    });
    const run = await chat.say(id, "prépare la facture");
    expect(run.status).toBe("success");
    return { ...scripted, run, question: await questionOf(run.id) };
  }

  it("ends its message, which is over, with its call open", async () => {
    const { run, question, requests } = await asked(COUNTRY);
    expect(requests).toHaveLength(1);
    const [user, call, end, ...others] = await entriesOf(run.id);
    expect(others).toEqual([]);
    expect(user).toMatchObject({ role: "user" });
    expect(call).toMatchObject({
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: question.call_id,
          name: "ask_user",
          question: true,
          arguments: { questions: [COUNTRY] },
        },
      ],
    });
    expect(end).toMatchObject({ type: "turn_end", data: { finish_reason: "stop" } });
    expect(run).toMatchObject({ status: "success", clientTools: null });
    expect(await chat.session(id)).toMatchObject({ generating: false, unread: true });
    // It is the person's to answer, in the chat: the calls a program answers know nothing of it.
    const headers = { ...authHeaders(ctx), "Content-Type": "application/json" };
    const answered = await getTestApp().request("/api/responses", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: run.packageId,
        previous_response_id: run.id,
        input: [{ type: "function_call_output", call_id: question.call_id, output: "France" }],
      }),
    });
    expect(answered.status).toBe(404);
    const read = await getTestApp().request(`/api/responses/${run.id}`, { headers });
    expect(read.status).toBe(404);
  });

  it("is told to the model with its bounds, and when not to ask", async () => {
    const { requests } = await asked(COUNTRY);
    const tool = requests[0]!.tools!.find(({ function: { name } }) => name === "ask_user")!;
    expect(tool.function.description).toBe(ASK_USER_DESCRIPTION);
    expect(tool.function.parameters).toMatchObject({
      properties: {
        questions: {
          minItems: 1,
          maxItems: 4,
          items: {
            required: ["question"],
            additionalProperties: false,
            properties: {
              question: { minLength: 1, maxLength: 300 },
              choices: {
                minItems: 2,
                maxItems: 6,
                items: {
                  properties: { label: { maxLength: 80 }, help: { maxLength: 200 } },
                },
              },
            },
          },
        },
      },
    });
    for (const bound of ["1 to 4", "300", "2 to 6", "80", "200"]) {
      expect(ASK_USER_DESCRIPTION).toContain(bound);
    }
    expect(ASK_USER_DESCRIPTION).toContain("Never ask for a password, a key or a code");
    expect(ASK_USER_DESCRIPTION).toContain("missing connection");
    expect(systemTextOf(requests[0]!)).toContain("`ask_user`");
  });

  it("past its bounds is refused to the model, which goes on in the same message", async () => {
    let step = 0;
    const { requests } = script(() =>
      step++ === 0 ? ask(COUNTRY, COUNTRY, COUNTRY, COUNTRY, COUNTRY) : "Je prends la France.",
    );
    const run = await chat.say(id, "prépare la facture");
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.at(-1)!.role).toBe("tool");
    expect(responsesIn(await entriesOf(run.id))).toMatchObject([{ is_error: true }]);
    expect(run.status).toBe("success");
    // Answered already: the next message opens on the person's words alone.
    const next = await chat.say(id, "merci");
    expect((await entriesOf(next.id))[0]).toMatchObject({ role: "user" });
  });

  describe("answered on its card", () => {
    it("opens the next message on the answer, which the model reads as the call's result", async () => {
      const { run, question, requests } = await asked(COUNTRY, TEAMS, {
        question: "Une échéance ?",
      });
      const answers = [
        { choices: ["Canada"], text: "au Québec" },
        { choices: ["Ventes", "Compta"] },
        {},
      ];
      const response = await chat.post(id, { answer: { ...question, answers } });
      expect(response.status).toBe(202);
      const accepted = (await response.json()) as Record<string, unknown>;
      const next = await runEnded(String(accepted.turn_id));
      expect(next).toMatchObject({ status: "success", previousRunId: run.id });

      const [answered, carried, said, end] = await entriesOf(next.id);
      expect(answered).toMatchObject({
        role: "tool",
        parts: [{ id: question.call_id, is_error: false, response: { answers } }],
      });
      expect(carried).toMatchObject({
        id: accepted.user_entry_id,
        type: "reprompt",
        data: { reason: "question_answered" },
      });
      expect(accepted.uploads).toEqual([]);
      expect(said).toMatchObject({ role: "assistant" });
      expect(end).toMatchObject({ type: "turn_end" });

      const read = requests.at(-1)!.messages;
      expect(read.slice(-3).map(({ role }) => role)).toEqual(["assistant", "tool", "user"]);
      expect(textOf(read.at(-2))).toBe(
        "The user answered.\n" +
          "1. Quel pays ?\nChosen: Canada\nWritten: au Québec\n" +
          "2. Quelles équipes ?\nChosen: Ventes; Compta\n" +
          "3. Une échéance ?\nNo answer.",
      );
      expect(textOf(read.at(-1))).toEndWith("just above. Carry on with what they asked.");
      // What the person answered is theirs: it marks the thread read, as their message does.
      expect((await chat.row(id))!.lastReadEntryId).toBe(Number(accepted.user_entry_id));
    });

    it("may be skipped, and the model is told not to ask again", async () => {
      const { question, requests } = await asked(COUNTRY);
      const next = await chat.open(id, { answer: { ...question, skipped: true } });
      expect(answerIn(await entriesOf(next.id))!.response).toMatchObject({ skipped: true });
      expect(textOf(requests.at(-1)!.messages.at(-2))).toStartWith(
        "The user chose not to answer. Do not ask it again",
      );
    });

    it("refuses what the question does not take, and stays open", async () => {
      const { question } = await asked(COUNTRY, TEAMS);
      const refused = [
        { answers: [{ choices: ["France"] }] },
        { answers: [{}, {}] },
        { answers: [{ choices: ["Belgique"] }, {}] },
        { answers: [{ choices: ["France", "Canada"] }, {}] },
        { answers: [{}, { choices: ["Ventes", "Ventes"] }] },
        { answers: [{ text: "x".repeat(4_001) }, {}] },
        { answers: [{ text: "  " }, {}] },
        { answers: [{}, {}], skipped: true },
        {},
        { call_id: "call_other", skipped: true },
      ];
      for (const reply of refused) {
        const response = await chat.post(id, { answer: { ...question, ...reply } });
        expect({ reply, status: response.status }).toMatchObject({ status: 400 });
        const body = (await response.json()) as { param?: string; errors?: { field: string }[] };
        expect(body.param ?? body.errors![0]!.field).toStartWith("answer");
      }
      expect(await messages()).toHaveLength(1);
      await chat.open(id, { answer: { ...question, answers: [{ choices: ["France"] }, {}] } });
    });
  });

  it("is answered by a plain message, which the answer names and which follows it", async () => {
    const { question, requests } = await asked(COUNTRY);
    const next = await chat.say(id, "plutôt la Suisse");
    const [answered, user] = await entriesOf(next.id);
    expect(answered).toMatchObject({
      role: "tool",
      parts: [{ id: question.call_id, response: { in_message: true } }],
    });
    expect(user).toMatchObject({ role: "user", parts: [{ content: "plutôt la Suisse" }] });
    const read = requests.at(-1)!.messages;
    expect(textOf(read.at(-2))).toBe(
      "The user answered with a message of their own, which follows.",
    );
    expect(textOf(read.at(-1))).toEndWith("plutôt la Suisse");
  });

  it("is told to one of many answers sent at once; the others learn which", async () => {
    const { question } = await asked(COUNTRY);
    const gate = Promise.withResolvers<void>();
    script(async (_request, signal) => {
      await Promise.race([gate.promise, hang(signal)]);
      return "Bien.";
    });
    const replies = [
      ...["France", "Canada", "France", "Canada"].map((label) => ({
        answer: { ...question, answers: [{ choices: [label] }] },
      })),
      { answer: { ...question, skipped: true } },
      { message: messageOf("la Suisse") },
    ];
    const responses = await Promise.all(replies.map((body) => chat.post(id, body)));
    const won = responses.findIndex(({ status }) => status === 202);
    expect(responses.filter(({ status }) => status === 202)).toHaveLength(1);
    gate.resolve();
    const { turn_id } = (await responses[won]!.json()) as { turn_id: string };
    await runEnded(turn_id);
    const recorded = answerIn(await entriesOf(turn_id))!.response as Record<string, unknown>;
    const { content: _content, ...outcome } = recorded;
    for (const [i, response] of responses.entries()) {
      if (i === won) continue;
      const body = await response.json();
      if (i === replies.length - 1) {
        // A message is not an answer to a card: it may be sent again after this one.
        expect(body).toMatchObject({ code: "chat_turn_in_flight" });
      } else {
        expect({ status: response.status, body }).toEqual({
          status: 200,
          body: { turn_id, answered: outcome },
        });
      }
    }
    expect(await messages()).toHaveLength(2);
    // As late as one likes.
    const late = await chat.post(id, { answer: { ...question, skipped: true } });
    expect({ status: late.status, body: await late.json() }).toEqual({
      status: 200,
      body: { turn_id, answered: outcome },
    });
  });

  describe("while a message is prepared", () => {
    const readNow = () => openSession(id, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId]);
    /** `opening` sent on the conversation as `conversation` reads it. */
    const launch = async (
      conversation: ReturnType<typeof readNow>,
      opening: PersonOpening,
    ): ReturnType<typeof launchMessage> =>
      launchMessage({
        author: (await authorNow(ctx.orgId, ctx.user.id, undefined))!,
        chatSessionId: id,
        conversation,
        choices: {},
        model: {},
        opening,
      });

    it("is told to an answer that lost the conversation to another", async () => {
      const { question } = await asked(COUNTRY);
      const before = await readNow();
      const first = await chat.open(id, {
        answer: { ...question, answers: [{ choices: ["France"] }] },
      });
      const lost = await launch(Promise.resolve(before), {
        answer: { ...question, skipped: true },
      });
      expect(lost).toEqual({
        answered: { turnId: first.id, answered: { answers: [{ choices: ["France"] }] } },
      });
    });

    it("is answered by a message read before it was asked", async () => {
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const { requests } = script(async ({ messages: sent }, signal) => {
        if (lastUserText({ messages: sent }).endsWith("la Suisse")) return "Bien.";
        entered.resolve();
        await Promise.race([gate.promise, hang(signal)]);
        return ask(COUNTRY);
      });
      const asking = await chat.accepted(id, "prépare la facture");
      await entered.promise;
      const ending = async () => {
        gate.resolve();
        await runEnded(asking);
        return readNow();
      };
      const launched = await launch(ending(), {
        message: { role: "user", parts: [{ type: "text", text: "la Suisse" }] },
      });
      if (!("started" in launched)) throw new Error("the message did not start");
      await launched.started.ended;
      const [answered, said] = await entriesOf(launched.started.runId);
      expect(answerIn([answered!])!.response).toMatchObject({ in_message: true });
      expect(said).toMatchObject({ role: "user" });
      expect(
        requests
          .at(-1)!
          .messages.map(({ role }) => role)
          .slice(-3),
      ).toEqual(["assistant", "tool", "user"]);
    });
  });

  it("is open again when the message that answered it is refused", async () => {
    const { question } = await asked(COUNTRY);
    await failTranscriptInsert("question_answered", "40001");
    const answer = { ...question, answers: [{ choices: ["France"] }] };
    expect((await chat.post(id, { answer })).status).toBe(500);
    await clearTranscriptFault();
    expect(await messages()).toHaveLength(1);
    expect(answerIn(await chat.transcript(id))).toBeUndefined();
    await chat.open(id, { answer });
    expect(answerIn(await chat.transcript(id))!.response).toMatchObject({
      answers: answer.answers,
    });
  });

  describe("with other calls in its step", () => {
    it("waits for the results of the tools, which its message stores", async () => {
      const { requests } = script(({ messages: sent }) =>
        sent.at(-1)!.role === "user" && !lastUserText({ messages: sent }).includes("just above")
          ? [ask(COUNTRY), { name: "get_me", arguments: {} }]
          : "Bien.",
      );
      const run = await chat.say(id, "prépare la facture");
      expect(requests).toHaveLength(1);
      const stored = await entriesOf(run.id);
      expect(stored.map((entry) => (entry.kind === "step" ? entry.type : entry.role))).toEqual([
        "user",
        "assistant",
        "tool",
        "turn_end",
      ]);
      expect(stored[2]).toMatchObject({ parts: [{ is_error: false }] });
      await chat.open(id, { answer: { ...(await questionOf(run.id)), skipped: true } });
      const read = requests
        .at(-1)!
        .messages.slice(-4)
        .map(({ role }) => role);
      expect(read).toEqual(["assistant", "tool", "tool", "user"]);
    });

    it("leaves a card of settings beside it, each answered on its own", async () => {
      const { requests } = script(({ messages: sent }) =>
        lastUserText({ messages: sent }).endsWith("prépare la facture") && sent.length === 2
          ? [
              ask(COUNTRY),
              {
                name: "propose_settings",
                arguments: {
                  reason: "Vous l'avez demandé",
                  changes: [{ kind: "memory", enabled: false }],
                },
              },
            ]
          : "Bien.",
      );
      const run = await chat.say(id, "prépare la facture");
      expect(requests).toHaveLength(1);
      const [card] = await db.select().from(assistantProposals);
      expect(card).toMatchObject({ status: "open", runId: run.id, chatSessionId: id });
      const responses = responsesIn(await entriesOf(run.id));
      expect(responses).toMatchObject([{ is_error: false }]);
      expect(JSON.stringify(responses)).toContain(card!.id);

      await refuseProposal({ orgId: ctx.orgId, userId: ctx.user.id }, card!.id);
      // Decided on the card alone: the question still waits.
      const answer = { ...(await questionOf(run.id)), answers: [{ choices: ["France"] }] };
      expect((await chat.open(id, { answer })).status).toBe("success");
      expect(platformTextOf(requests[1]!)).toContain(card!.id);
      const results = requests[1]!.messages.filter(({ role }) => role === "tool").map(textOf);
      expect(results).toHaveLength(2);
      expect(results.join("\n")).toContain("Chosen: France");
    });

    it("is the only one shown: a second one is answered at once with an error", async () => {
      let step = 0;
      const { requests } = script(() => (step++ === 0 ? [ask(COUNTRY), ask(TEAMS)] : "Bien."));
      const run = await chat.say(id, "prépare la facture");
      expect(requests).toHaveLength(1);
      const stored = await entriesOf(run.id);
      const calls = stored.flatMap((entry) =>
        entry.kind === "message" && entry.role === "assistant"
          ? entry.parts.filter((part) => part.type === "tool_call")
          : [],
      );
      expect(calls).toHaveLength(2);
      expect(responsesIn(stored)).toMatchObject([{ id: calls[1]!.id, is_error: true }]);
      const next = await chat.open(id, {
        answer: {
          turn_id: run.id,
          call_id: calls[0]!.id,
          answers: [{ choices: ["France"] }],
        },
      });
      expect(next.status).toBe("success");
    });
  });

  describe("of a message that did not end by itself", () => {
    it("takes no answer once its message is stopped, another tool of the step still at work", async () => {
      const working = Promise.withResolvers<void>();
      script((request, signal) => {
        if (!toolNames(request).includes("ask_user")) {
          working.resolve();
          return hang(signal);
        }
        return [
          ask(COUNTRY),
          {
            name: "start_run",
            arguments: {
              kind: "inline",
              space_id: ctx.defaultSpaceId,
              prompt: "Compte",
              answer_to: "you",
              manifest: { display_name: "Compteur" },
            },
          },
        ];
      });
      await chat.accepted(id, "prépare la facture");
      await working.promise;
      expect((await chat.request(`/sessions/${id}/stop`, "POST")).status).toBe(204);
      const run = await chat.ended(id);
      expect(run.status).toBe("cancelled");
      const question = await questionOf(run.id);
      const refused = await chat.post(id, { answer: { ...question, skipped: true } });
      expect({ status: refused.status, body: await refused.json() }).toMatchObject({
        status: 409,
        body: { code: "chat_question_closed" },
      });
      // The conversation goes on all the same, and its model is given a result for every call.
      const { requests } = script(() => "Bien.");
      expect((await chat.say(id, "reprenons")).status).toBe("success");
      const read = requests[0]!.messages;
      const calls = read.flatMap((message) => message.tool_calls ?? []) as { id: string }[];
      const results = read.filter(({ role }) => role === "tool");
      expect(results).toHaveLength(calls.length);
      expect(JSON.stringify(read)).not.toContain("which follows");
      // The agent it launched holds a seat of this process until it ends.
      const [agent] = await db
        .update(runs)
        .set({ chatEndOwed: false })
        .where(eq(runs.originChatSessionId, id))
        .returning({ id: runs.id });
      const headers = { ...authHeaders(ctx), "X-Space-Id": ctx.defaultSpaceId };
      await getTestApp().request(`/api/runs/${agent!.id}/cancel`, { method: "POST", headers });
      await waitUntil("its seat", () => runGateStats().active === 0);
    });

    const watchdog = () =>
      runWatchdogTick({ intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 100 });
    for (const [pass, sweep] of [
      ["the watchdog", watchdog],
      ["the boot of an instance", finalizeOrphanedRuns],
    ] as const) {
      it(`is closed by ${pass} with a message whose process died, and left open after one that ended`, async () => {
        const silent = { lastHeartbeatAt: new Date(Date.now() - 120_000) };
        const { run, question } = await asked(COUNTRY);
        await db.update(runs).set(silent).where(eq(runs.id, run.id));
        expect(await sweep()).toBe(0);
        const answer = { ...question, answers: [{ choices: ["France"] }] };
        expect((await chat.open(id, { answer })).status).toBe("success");

        const packageId = (await assistantOf(ctx)).packageId;
        const dead = await seedMessage(ctx, packageId, id, {
          status: "running",
          previousRunId: (await chat.row(id))!.headRunId,
          ...silent,
          entries: [
            { kind: "message", role: "user", parts: [{ type: "text", content: "et la suite ?" }] },
            {
              kind: "message",
              role: "assistant",
              parts: [
                {
                  type: "tool_call",
                  id: "call_dead",
                  name: "ask_user",
                  arguments: { questions: [TEAMS] },
                  question: true,
                },
              ],
            },
          ],
        });
        expect(await sweep()).toBe(1);
        const refused = await chat.post(id, {
          answer: { turn_id: dead.id, call_id: "call_dead", skipped: true },
        });
        expect({ status: refused.status, body: await refused.json() }).toMatchObject({
          status: 409,
          body: { code: "chat_question_closed" },
        });
        const { requests } = script(() => "Bien.");
        expect((await chat.say(id, "reprenons")).status).toBe("success");
        const calls = requests[0]!.messages.flatMap((message) => message.tool_calls ?? []);
        expect(requests[0]!.messages.filter(({ role }) => role === "tool")).toHaveLength(
          calls.length,
        );
      });
    }

    describe("whose answer was stored by a process that died before its message began", () => {
      /** The question of `run`, answered by a message that holds that answer alone. */
      async function lost(run: { id: string }, callId: string, outcome: QuestionOutcome) {
        const { packageId } = await assistantOf(ctx);
        const questions = [COUNTRY];
        const dead = await seedMessage(ctx, packageId, id, {
          status: "running",
          previousRunId: run.id,
          lastHeartbeatAt: new Date(Date.now() - 120_000),
          entries: [answerEntry({ turnId: run.id, callId, questions }, outcome)],
        });
        expect(await watchdog()).toBe(1);
        return { replaces_turn_id: dead.id, head_turn_id: dead.id };
      }

      it("is answered the same by a retry, or otherwise", async () => {
        const { run, question, requests } = await asked(COUNTRY);
        const outcome = { answers: [{ choices: ["France"] }] };
        const result = () => textOf(requests.at(-1)!.messages.at(-2));
        const next = await chat.open(id, await lost(run, question.call_id, outcome));
        expect(next).toMatchObject({ status: "success", previousRunId: run.id });
        expect(result()).toContain("Chosen: France");

        const answer = { ...question, answers: [{ choices: ["Canada"] }] };
        await chat.open(id, { ...(await lost(run, question.call_id, outcome)), answer });
        expect(result()).toContain("Chosen: Canada");
      });

      it("by a message whose words were lost, takes them again", async () => {
        const { run, question, requests } = await asked(COUNTRY);
        const version = await lost(run, question.call_id, { in_message: true });
        const refused = await chat.post(id, version);
        expect({ status: refused.status, body: await refused.json() }).toMatchObject({
          status: 400,
          body: { param: "message" },
        });
        await chat.open(id, { ...version, message: messageOf("la Suisse") });
        expect(lastUserText(requests.at(-1)!)).toEndWith("la Suisse");
      });
    });

    it("of a message still running, waits for its end", async () => {
      const { question } = await asked(COUNTRY);
      const entered = Promise.withResolvers<void>();
      script(async (_request, signal) => {
        entered.resolve();
        return hang(signal);
      });
      const sent = await chat.accepted(id, "la Suisse");
      await entered.promise;
      const answer = await chat.post(id, { answer: { ...question, turn_id: sent, skipped: true } });
      expect(await answer.json()).toMatchObject({ code: "chat_turn_in_flight" });
      await chat.request(`/sessions/${id}/stop`, "POST");
      await chat.ended(id);
    });
  });

  describe("and the runs the conversation launched", () => {
    const launched = (originRunId: string) =>
      seedRun({
        packageId: null,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "success",
        completedAt: new Date(Date.now() - 1_000),
        result: { output: "42 factures" },
        originChatSessionId: id,
        originRunId,
        chatEndOwed: true,
      });

    it("opens no message for them, whoever looks, and tells them with the answer", async () => {
      const { run, question, requests } = await asked(COUNTRY);
      const ended = await launched(run.id);
      const conversation = { orgId: ctx.orgId, sessionId: id };
      expect(await wakeConversation(conversation)).toBeUndefined();
      await sweepOwedConversations(new Date());
      expect(await postOwedNotices(conversation)).toBe(0);
      expect(await messages()).toHaveLength(1);
      expect(requests).toHaveLength(1);

      await chat.open(id, { answer: { ...question, answers: [{ choices: ["France"] }] } });
      expect(requests).toHaveLength(2);
      const told = platformTextOf(requests[1]!);
      expect(told).toContain("A run you launched ended.");
      expect(told).toContain(ended.id);
      expect(told).toContain("42 factures");
      // Told once.
      await wakeConversation(conversation);
      await chat.say(id, "merci");
      expect(requests).toHaveLength(3);
      expect(platformTextOf(requests[2]!)).not.toContain(ended.id);
      const [row] = await db.select().from(runs).where(eq(runs.id, ended.id));
      expect(row!.chatEndOwed).toBe(false);
    });

    it("tells them with a plain message as well", async () => {
      const { run, requests } = await asked(COUNTRY);
      const ended = await launched(run.id);
      await chat.say(id, "la Suisse");
      expect(platformTextOf(requests[1]!)).toContain(ended.id);
      expect(lastUserText(requests[1]!)).toEndWith("la Suisse");
    });
  });

  describe("is asked in the chat alone", () => {
    it("by an assistant that has the tool, as its author", async () => {
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toContain("ask_user");
      const preview = {
        [VIEW_AS_HEADER]: `org_role=member; space=${ctx.defaultSpaceId}; role=preset:builder`,
      };
      await chatOf(ctx, preview).say(chat.newId(), "deux");
      expect(toolNames(requests[1]!)).not.toContain("ask_user");
      expect(systemTextOf(requests[1]!)).not.toContain("ask_user");
    });

    it("not by one whose owner took the tool from it", async () => {
      await withTools((tools) => tools.filter((name) => name !== "ask_user"));
      const { requests } = script(() => "Vu.");
      await chat.say(id, "un");
      expect(toolNames(requests[0]!)).toContain("start_run");
      expect(toolNames(requests[0]!)).not.toContain("ask_user");
      expect(systemTextOf(requests[0]!)).not.toContain("ask_user");
    });

    /** The assistant with the platform tools `change` makes of its own. */
    async function withTools(change: (tools: string[]) => string[]) {
      const { packageId, scope } = await assistantOf(ctx);
      const [row] = await db.select().from(packages).where(eq(packages.id, packageId));
      const manifest = structuredClone(row!.draftManifest) as {
        integrations_configuration: Record<string, { tools: string[] }>;
      };
      const platform = manifest.integrations_configuration[PLATFORM_INTEGRATION_ID]!;
      expect(platform.tools).toContain("ask_user");
      platform.tools = change(platform.tools);
      await db.update(packages).set({ draftManifest: manifest }).where(eq(packages.id, packageId));
      return { packageId, spaceId: scope.spaceId };
    }

    /** The run `runId`, over, was served the platform's tools and not the one that asks. */
    async function expectNotAsked(runId: string, { requests }: ReturnType<typeof script>) {
      const run = await runEnded(runId);
      expect({ status: run.status, error: run.error }).toMatchObject({ status: "success" });
      const offered = toolNames(requests[0]!);
      expect(offered).toContain(platformToolName("log"));
      expect(offered.filter((name) => name.endsWith("ask_user"))).toEqual([]);
      // Nor is it told missing: nothing went wrong.
      expect(run.metadata ?? {}).not.toHaveProperty("unavailable_tools");
      return run;
    }

    it("never by a run that is no message, whatever its agent selects", async () => {
      for (const tools of [["log", "ask_user"], undefined]) {
        const scripted = script(() => "Vu.");
        const runId = await launchInlineRun(ctx, "Fais-le", {
          display_name: "Demandeur",
          dependencies: { integrations: { "@appstrate/platform": "*" } },
          ...(tools ? { integrations_configuration: { "@appstrate/platform": { tools } } } : {}),
        });
        await expectNotAsked(runId, scripted);
      }
    });

    describe("nor by a saved agent that selects it", () => {
      const launch = async (agentId: string, headers: Record<string, string>, input = {}) => {
        const response = await getTestApp().request(`/api/agents/${agentId}/run`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ input }),
        });
        const launched = (await response.json()) as { id: string };
        expect({ status: response.status, launched }).toMatchObject({ status: 201 });
        return launched.id;
      };

      /** The assistant, which has the tool, with one the test tells a run's tools by. */
      const withLog = () => withTools((tools) => [...tools, "log"]);
      const input = { message: "Fais-le" };

      it("the assistant, launched by hand", async () => {
        const { packageId, spaceId } = await withLog();
        const scripted = script(() => "Vu.");
        const headers = { ...authHeaders(ctx), "X-Space-Id": spaceId };
        const run = await expectNotAsked(await launch(packageId, headers, input), scripted);
        expect(run).toMatchObject({ ofAssistant: true, messageSessionId: null });
      });

      it("the assistant, on its schedule", async () => {
        const { packageId, spaceId } = await withLog();
        const at = { packageId, orgId: ctx.orgId, spaceId, userId: ctx.user.id };
        const schedule = await seedSchedule({ ...at, input });
        const scripted = script(() => "Vu.");
        await triggerScheduledRun(schedule.id);
        const [run] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
        await expectNotAsked(run!.id, scripted);
      });

      it("an agent of a team, launched with an API key", async () => {
        const at = { orgId: ctx.orgId, createdBy: ctx.user.id };
        const agent = await seedActingAgent({
          id: `@${ctx.org.slug}/demandeur`,
          ...at,
          homeSpaceId: ctx.defaultSpaceId,
          tools: ["log", "ask_user"],
        });
        const key = await seedApiKey({
          ...at,
          spaceId: ctx.defaultSpaceId,
          scopes: ["agents:read", "agents:run"],
        });
        const scripted = script(() => "Vu.");
        const headers = { Authorization: `Bearer ${key.rawKey}` };
        await expectNotAsked(await launch(agent, headers), scripted);
      });
    });
  });
});
