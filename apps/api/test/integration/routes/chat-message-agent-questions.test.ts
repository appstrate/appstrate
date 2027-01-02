// SPDX-License-Identifier: Apache-2.0

/**
 * A question of an agent the assistant launched: what its model makes of it, and how the person's
 * reply reaches the agent. The platform is the real one, runs included; only the model provider is
 * scripted, the assistant's and the agent's apart.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { downloadFile } from "@appstrate/db/storage";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { QuestionReply } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { RUN_CONNECT_OFFERS_HEADER } from "@appstrate/core/start-run-client";
import * as rights from "../../../src/services/chat-messages/answer.ts";
import * as claims from "../../../src/services/chat-messages/claim.ts";
import * as conversations from "../../../src/services/chat-messages/conversation.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import * as background from "../../../src/services/run-launcher/execute-background.ts";
import { defaultModel } from "../../../src/services/org-models.ts";
import { getTestApp } from "../../helpers/app.ts";
import type { TestContext } from "../../helpers/auth.ts";
import { createTestUser, addOrgMember } from "../../helpers/auth.ts";
import { changePlatformTools } from "../../helpers/assistant.ts";
import { seedAskingTurn, seedTurn } from "../../helpers/conversation-fixtures.ts";
import { seedConnectionTestIntegration } from "../../helpers/run-connection-fixtures.ts";
import { _setRunLimitsForTesting, initRunLimits } from "../../../src/services/run-limits.ts";
import { runWatchdogTick } from "../../../src/services/run-watchdog.ts";
import {
  RUN_WORKSPACE_BUCKET,
  runWorkspaceFileKey,
} from "../../../src/services/run-workspace-manifest.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
import {
  chatOf,
  fileMessage,
  lastUserText,
  messageOf,
  seedChat,
  textOf,
  toolNames,
  useChatScript,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { db } from "../../helpers/db.ts";
import {
  bearerApiKeyAuth,
  bearerOauthAuth,
  seedProxyConnection,
  seedProxyIntegration,
} from "../../helpers/credential-proxy-fixtures.ts";
import { readRunFilesManifest } from "../../helpers/files.ts";
import { apiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { runEnded } from "../../helpers/scripted-model.ts";
import type { CompletionAnswer } from "../../../../../e2e/helpers/completion-stream.ts";

const PERIOD = {
  question: "Sur quelle période ?",
  choices: [{ label: "Par mois" }, { label: "Par trimestre" }],
};
const FORMAT = { question: "Quel format ?" };
const REPLY = { answers: [{ choices: ["Par mois"], text: "depuis janvier" }] };
const ASKS = {
  dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
  integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools: ["ask_user"] } },
};

type Call = { name: string; arguments: Record<string, unknown> };

describe("a question of an agent the assistant launched", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let modelId: string;
  let agentId: string;
  const script = useChatScript();

  beforeEach(async () => {
    ({ ctx, chat, id, modelId } = await seedChat());
    await defaultModel.setDefault(ctx.orgId, modelId);
    agentId = await seedServedAgent(ctx, "comptable", ASKS);
  });

  /**
   * Scripts both models: the agent asks `questions` when its run opens on a task, then says what it
   * was answered. The assistant's gives `calls` one after the other, a function of its request or
   * not, one for each message whose last word is not a tool's result; then "Bien.".
   */
  function converse(questions: Record<string, unknown>[], ...calls: (Call | Call[] | string)[]) {
    const assistant: ModelRequest[] = [];
    const agent: ModelRequest[] = [];
    let turn = 0;
    script((request): CompletionAnswer => {
      if (toolNames(request).includes("appstrate_platform__continue_run")) {
        assistant.push(request);
        if (request.messages.at(-1)!.role === "tool") return "Bien.";
        return (calls[turn++] ?? "Bien.") as CompletionAnswer;
      }
      agent.push(request);
      const answered = request.messages.findLast(({ role }) => role === "tool");
      return answered
        ? `Reçu : ${textOf(answered)}`
        : ({ name: "ask_user", arguments: { questions } } as CompletionAnswer);
    });
    return { assistant, agent };
  }
  const start = (answerTo: "user" | "you", over: Record<string, unknown> = {}): Call => ({
    name: "appstrate_platform__start_run",
    arguments: {
      kind: "agent",
      scope: `@${ctx.org.slug}`,
      name: "comptable",
      space_id: ctx.defaultSpaceId,
      message: { text: "Fais le bilan" },
      answer_to: answerTo,
      ...over,
    },
  });
  const inline = (
    prompt: string,
    manifest: Record<string, unknown> = {},
    over: Record<string, unknown> = {},
  ): Call => ({
    name: "appstrate_platform__start_run",
    arguments: {
      kind: "inline",
      manifest: { display_name: "comptable", ...ASKS, ...manifest },
      prompt,
      space_id: ctx.defaultSpaceId,
      answer_to: "user",
      ...over,
    },
  });
  const goOn = (over: Record<string, unknown> = {}): Call => ({
    name: "appstrate_platform__continue_run",
    arguments: { agent: "comptable", answer_to: "user", ...over },
  });
  const launched = () =>
    db
      .select()
      .from(runs)
      .where(and(eq(runs.originChatSessionId, id), eq(runs.packageId, agentId)))
      .orderBy(asc(runs.startedAt), asc(runs.id));
  /** Every run of the conversation: each inline one has a package of its own. */
  const ofChat = () =>
    db
      .select()
      .from(runs)
      .where(eq(runs.originChatSessionId, id))
      .orderBy(asc(runs.startedAt), asc(runs.id));
  const entriesOf = async (turnId: string) =>
    (await chat.transcript(id)).filter((entry) => entry.turn_id === turnId);
  const toolResult = (entries: readonly PublicTranscriptEntry[]) =>
    entries.flatMap((entry) =>
      entry.kind === "message" && entry.role === "tool" ? entry.parts : [],
    )[0]!;
  const replyTo = (runId: string, reply: QuestionReply | Record<string, unknown> = REPLY) => ({
    runId,
    ...reply,
  });
  /** What the agent's model read of the answer it was given last. */
  const readByAgent = (agent: ModelRequest[]) =>
    textOf(agent.at(-1)!.messages.findLast(({ role }) => role === "tool"));
  /** The conversation up to the question of an agent shown to the person. */
  async function asked(questions: Record<string, unknown>[], ...calls: (Call | Call[] | string)[]) {
    const models = converse(questions, start("user"), ...calls);
    const turn = await chat.say(id, "fais le bilan");
    expect(turn.status).toBe("success");
    const [run] = await launched();
    expect(run).toMatchObject({ status: "input_required", originRunId: turn.id });
    return { ...models, turn, run: run! };
  }
  const refusalOf = async (response: Response): Promise<Record<string, unknown>> => ({
    status: response.status,
    ...((await response.json()) as Record<string, unknown>),
  });

  it("is shown as the agent wrote it: the turn ends there, with nothing of the model", async () => {
    const { assistant, turn, run } = await asked([PERIOD]);
    expect(assistant).toHaveLength(1);
    const stored = await entriesOf(turn.id);
    expect(stored.at(-1)).toMatchObject({ type: "turn_end", data: { finish_reason: "stop" } });
    const { response } = toolResult(stored) as { response: { content: { text: string }[] } };
    expect(response).toMatchObject({ shownToUser: true });
    expect(JSON.parse(response.content[0]!.text)).toMatchObject({
      id: run.id,
      status: "input_required",
      question: { questions: [PERIOD] },
    });
    const { how_to_answer } = JSON.parse(response.content[0]!.text).question;
    expect(how_to_answer).toContain("do not ask it again and add nothing about it");
    expect(JSON.stringify(response.content)).not.toContain('kind: \\"answer');
    expect(await chat.session(id)).toMatchObject({ generating: false });
  });

  it("comes back to an assistant that launched it for itself, which answers it", async () => {
    const { assistant, agent } = converse(
      [PERIOD],
      start("you"),
      goOn({ answer: { answers: [{ choices: ["Par trimestre"] }] } }),
    );
    const turn = await chat.say(id, "fais le bilan");
    const { response } = toolResult(await entriesOf(turn.id)) as { response: object };
    expect(response).not.toHaveProperty("shownToUser");
    expect(assistant).toHaveLength(2);
    expect(textOf(assistant[1]!.messages.at(-1))).toContain("The agent asks you");
    await chat.say(id, "par trimestre");
    expect(readByAgent(agent)).toBe("Answered.\n1. Sur quelle période ?\nChosen: Par trimestre");
  });

  describe("answered on its card", () => {
    it("reaches the agent as the person gave it, with no word of the assistant's model", async () => {
      const { assistant, agent, turn, run } = await asked([PERIOD]);
      const next = await chat.open(id, { answer: replyTo(run.id) });
      expect(next).toMatchObject({ previousRunId: turn.id, status: "success" });
      expect(assistant).toHaveLength(1);
      expect(readByAgent(agent)).toBe(
        "Answered.\n1. Sur quelle période ?\nChosen: Par mois\nWritten: depuis janvier",
      );
      const [, answering] = await launched();
      expect(answering).toMatchObject({
        previousRunId: run.id,
        originRunId: next.id,
        status: "success",
      });

      const [said, launch, call, response, end] = await entriesOf(next.id);
      expect(said).toMatchObject({
        role: "user",
        parts: [
          {
            type: "agent_answer",
            runId: run.id,
            agent: run.agentName,
            questions: [PERIOD],
            reply: REPLY,
          },
        ],
      });
      const callId = answering!.originToolCallId!;
      expect(launch).toMatchObject({
        type: "run_launched",
        data: { tool_call_id: callId, runId: answering!.id },
      });
      expect(call).toMatchObject({
        role: "assistant",
        parts: [
          {
            type: "tool_call",
            id: callId,
            name: "appstrate_platform__start_run",
            arguments: { kind: "answer", previous_response_id: run.id, answer: REPLY },
          },
        ],
      });
      expect(call).not.toHaveProperty("model");
      // What the agent then answers is the person's to read, as after any launch.
      expect(response).toMatchObject({ role: "tool", parts: [{ id: callId }] });
      expect(toolResult([response!]).response).toMatchObject({ shownToUser: true });
      expect(end).toMatchObject({
        type: "turn_end",
        data: { finish_reason: "stop", step_count: 0 },
      });
      // No model answered: none is named.
      expect(end).not.toHaveProperty("data.model_id");

      // The next message's model reads what was sent, and that nothing is left to send.
      const later = converse([PERIOD]);
      await chat.say(id, "merci");
      const read = later.assistant[0]!.messages;
      const reply = textOf(read.findLast((said) => textOf(said).includes("replied on the card")));
      expect(reply).toContain("do not send it again");
      expect(reply).toEndWith("1. Chosen: Par mois\nWritten: depuis janvier");
      expect(JSON.stringify(read)).toContain(answering!.id);
      expect(await launched()).toHaveLength(2);
    });

    it("may be skipped", async () => {
      const { agent, run } = await asked([PERIOD]);
      await chat.open(id, { answer: replyTo(run.id, { skipped: true }) });
      expect(readByAgent(agent)).toStartWith("No answer: go on without asking it again.");
    });

    it("brings the agent's next question, answered the same way", async () => {
      const { assistant, run } = await asked([PERIOD]);
      let format = false;
      script((request): CompletionAnswer => {
        if (toolNames(request).includes("appstrate_platform__continue_run")) return "Bien.";
        if (format) return `Reçu : ${textOf(request.messages.at(-1))}`;
        format = true;
        return { name: "ask_user", arguments: { questions: [FORMAT] } };
      });
      await chat.open(id, { answer: replyTo(run.id) });
      const [, second] = await launched();
      expect(second).toMatchObject({ status: "input_required", previousRunId: run.id });
      await chat.open(id, { answer: replyTo(second!.id, { answers: [{ text: "PDF" }] }) });
      expect((await launched()).at(-1)).toMatchObject({
        status: "success",
        previousRunId: second!.id,
      });
      expect(assistant).toHaveLength(1);
    });

    it("is the person's entry, though the assistant had a question of its own open", async () => {
      const { run } = await asked([PERIOD], {
        name: "ask_user",
        arguments: { questions: [FORMAT] },
      });
      expect(await chat.say(id, "et alors ?")).toMatchObject({ status: "input_required" });
      const accepted = await chat.post(id, { answer: replyTo(run.id) });
      const { turn_id, user_entry_id } = (await accepted.json()) as Record<string, string>;
      expect(await runEnded(turn_id!)).toMatchObject({ status: "success" });
      const [settled, said] = await entriesOf(turn_id!);
      expect(settled).toMatchObject({ role: "tool" });
      expect(said).toMatchObject({ id: user_entry_id, parts: [{ type: "agent_answer" }] });
    });

    it("asks the assistant's model only for what the agent leaves to say", async () => {
      const { run } = await asked([PERIOD]);
      const assistant: ModelRequest[] = [];
      script((request): CompletionAnswer => {
        if (!toolNames(request).includes("appstrate_platform__continue_run")) return "";
        assistant.push(request);
        return "Votre agent n'a rien répondu.";
      });
      const turn = await chat.open(id, { answer: replyTo(run.id) });
      const [, answering] = await launched();
      expect(answering).toMatchObject({ previousRunId: run.id });
      expect(assistant).toHaveLength(1);
      const [call, result] = assistant[0]!.messages.slice(-2);
      expect(JSON.stringify(call)).toContain(run.id);
      expect(textOf(result)).toContain(answering!.id);
      expect(lastUserText(assistant[0]!)).toContain("do not send it again");
      expect((await entriesOf(turn.id)).at(-1)).toMatchObject({ data: { step_count: 1 } });
    });

    describe("is refused with the launch it asks for, the question still open", () => {
      /** Refuses the reply to `runId` with what `refusal` says, and leaves no trace of the message. */
      async function expectRefused(
        runId: string,
        refusal: Record<string, unknown>,
        door: ReturnType<typeof chatOf> = chat,
      ) {
        const before = { row: await chat.row(id), entries: await chat.transcript(id) };
        const refused = await refusalOf(await door.post(id, { modelId, answer: replyTo(runId) }));
        expect(refused).toMatchObject(refusal);
        // The model it chose included, and the place of the conversation among the others.
        expect(await chat.row(id)).toEqual(before.row);
        expect(await chat.transcript(id)).toEqual(before.entries);
        expect(await chat.session(id)).toMatchObject({ generating: false });
        expect(await launched()).toHaveLength(1);
        return refused;
      }

      it("for an agent turned off, or a limit reached: the same reply is then taken", async () => {
        const { agent, run } = await asked([PERIOD]);
        const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
        await deactivatePackage(scope, agentId);
        const opened = spyOn(rights, "openMessageRights");
        try {
          await expectRefused(run.id, { status: 404 });
          // Nor does what it acted with outlive it.
          const { access } = opened.mock.results[0]!.value as rights.MessageRights;
          const { headers } = access;
          const { status } = await getTestApp().request(`/api/runs/${run.id}`, { headers });
          expect(status).toBe(401);
        } finally {
          opened.mockRestore();
        }
        await activatePackage(scope, agentId);
        _setRunLimitsForTesting({ max_concurrent_per_org: 1 });
        const other = await seedTurn(ctx, agentId, { status: "running" });
        try {
          await expectRefused(run.id, { status: 429 });
        } finally {
          initRunLimits();
          await db.update(runs).set({ status: "success" }).where(eq(runs.id, other.id));
        }
        await chat.open(id, { answer: replyTo(run.id) });
        expect(readByAgent(agent)).toEndWith("Written: depuis janvier");
      });

      it("for a connection the person has to make", async () => {
        const INTEGRATION = "@acme/service";
        const auth = bearerOauthAuth(["https://api.example.com/**"]);
        await seedConnectionTestIntegration(ctx, INTEGRATION, auth);
        const turn = await chat.say(id, "bonjour");
        agentId = await seedServedAgent(ctx, "releves", {
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          integrations_configuration: { [INTEGRATION]: { tools: ["search"], required: true } },
        });
        const run = await seedAskingTurn(ctx, agentId, {
          originRunId: turn.id,
          originChatSessionId: id,
        });
        const answers = [{ choices: ["Monthly"] }];
        const missing = { field: `integrations.${INTEGRATION}`, code: "not_connected" };
        const screen = chatOf(ctx, { [RUN_CONNECT_OFFERS_HEADER]: "1" });
        for (const door of [chat, screen]) {
          const refused = await refusalOf(
            await door.post(id, { answer: replyTo(run.id, { answers }) }),
          );
          expect(refused).toMatchObject({
            status: 409,
            code: "missing_integration_connection",
            errors: [missing],
          });
          // Only for whoever asks for it: a client with a screen.
          const [error] = refused.errors as { connect_url?: string }[];
          expect(!!error!.connect_url?.startsWith("http")).toBe(door === screen);
        }
        expect((await chat.row(id))!.headRunId).toBe(turn.id);
      });

      it("for an account that is gone: messages then answer and name others", async () => {
        const INTEGRATION = "@acme/service";
        await seedProxyIntegration(
          ctx,
          apiIntegrationManifest({
            name: INTEGRATION,
            apiCall: { authKey: "primary" },
            auths: { primary: bearerApiKeyAuth(["https://1.1.1.1/**"]) },
          }),
        );
        const turn = await chat.say(id, "bonjour");
        agentId = await seedServedAgent(ctx, "comptes", {
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          integrations_configuration: { [INTEGRATION]: { tools: ["api_call"] } },
        });
        const other = await seedProxyConnection(ctx, INTEGRATION, "primary", { token: "t" });
        const gone = { connectionId: crypto.randomUUID(), label: "Boutique", accountId: "gone" };
        const run = await seedAskingTurn(ctx, agentId, {
          originRunId: turn.id,
          originChatSessionId: id,
          resolvedConnections: { [INTEGRATION]: [{ ...gone, source: "fallback_auto" }] },
        });
        const answer = { answers: [{ choices: ["Monthly"] }] };
        const refused = await refusalOf(await chat.post(id, { answer: replyTo(run.id, answer) }));
        expect(refused).toMatchObject({
          status: 409,
          code: "missing_integration_connection",
          errors: [{ code: "override_connection_unavailable" }],
        });

        const reply = goOn({ agent: "comptes", answer });
        const { assistant } = converse([PERIOD], reply);
        await chat.say(id, "Par mois");
        expect(await launched()).toHaveLength(1);
        const read = assistant.at(-1)!.messages.map(textOf).join();
        expect(read).toContain("override_connection_unavailable");

        const third = await seedProxyConnection(ctx, INTEGRATION, "primary", { token: "t" }, "b");
        /** What the call to go on with `account` was refused for, or the run it launched. */
        const goOnWith = async (account: string, over: Record<string, unknown> = {}) => {
          const before = (await launched()).length;
          const connection_overrides = { [INTEGRATION]: [account] };
          const sent = converse(
            [PERIOD],
            goOn({ agent: "comptes", connection_overrides, ...over }),
          );
          await chat.say(id, "Prends l'autre compte");
          const after = await launched();
          return after.length > before
            ? after.at(-1)!
            : textOf(sent.assistant.at(-1)!.messages.at(-1));
        };
        // The words of the last message are not what the agent asked for.
        expect(await goOnWith(other)).toContain('"arguments":["answer"]');
        const answering = await goOnWith(other, { answer });
        expect(answering).toMatchObject({
          previousRunId: run.id,
          status: "success",
          resolvedConnections: { [INTEGRATION]: [{ connectionId: other }] },
        });
        expect(await goOnWith(third)).toContain("may only name the connection: write `message`");
        expect(await goOnWith(third, { message: "Et en mars ?" })).toMatchObject({
          previousRunId: (answering as { id: string }).id,
          message: { text: "Et en mars ?", files: [] },
          resolvedConnections: { [INTEGRATION]: [{ connectionId: third }] },
        });
      });

      it("for an assistant that may launch no agent", async () => {
        const { run } = await asked([PERIOD]);
        await changePlatformTools(ctx, (tools) => tools.filter((name) => name !== "start_run"));
        await expectRefused(run.id, { status: 409, code: "agent_launch_not_held" });
      });
    });

    /** What a stopped process leaves of the message answered last: the watchdog closes it. */
    async function closeLast() {
      const { headRunId } = (await chat.row(id))!;
      const [closed] = await db
        .update(runs)
        .set({ lastHeartbeatAt: new Date(Date.now() - 600_000) })
        .where(eq(runs.id, headRunId!))
        .returning({ id: runs.id });
      const limits = { intervalSeconds: 1, stallThresholdSeconds: 60, maxFinalizesPerTick: 9 };
      await runWatchdogTick(limits);
      expect(await runEnded(closed!.id)).toMatchObject({ status: "failed" });
      return closed!.id;
    }

    it("is taken again when the process stopped before the agent had it, and no model is told of it", async () => {
      const { assistant, agent, run } = await asked([PERIOD]);
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      await deactivatePackage(scope, agentId);
      const release = spyOn(claims, "releaseMessage").mockRejectedValue(new Error("stopped"));
      try {
        expect((await chat.post(id, { answer: replyTo(run.id) })).status).toBe(404);
      } finally {
        release.mockRestore();
      }
      await activatePackage(scope, agentId);
      await closeLast();

      await chat.say(id, "alors ?");
      expect(JSON.stringify(assistant.at(-1)!.messages)).not.toContain("replied on the card");
      expect(await launched()).toHaveLength(1);
      await chat.open(id, { answer: replyTo(run.id) });
      expect(readByAgent(agent)).toEndWith("Written: depuis janvier");
    });

    it("goes to no agent when its message is over before the launch", async () => {
      const open = rights.openMessageRights;
      const stop = (runId: string) =>
        db
          .update(runs)
          .set({ status: "cancelled", sinkClosedAt: new Date() })
          .where(eq(runs.id, runId));
      const over = [
        [stop, { status: 409, code: "chat_turn_scope_changed" }],
        [() => deleteConversation(ctx.orgId, id), { status: 403, code: "run_answer_not_yours" }],
      ] as const;
      const { run } = await asked([PERIOD]);
      for (const [end, refusal] of over) {
        const opened = spyOn(rights, "openMessageRights").mockImplementation((acting) => {
          const { access, close } = open(acting);
          const fetch = async (...request: Parameters<typeof access.fetch>) => {
            await end(acting.run.id);
            return access.fetch(...request);
          };
          return { access: { ...access, fetch: fetch as typeof access.fetch }, close };
        });
        try {
          const refused = await refusalOf(await chat.post(id, { answer: replyTo(run.id) }));
          expect(refused).toMatchObject(refusal);
        } finally {
          opened.mockRestore();
        }
        expect(await db.select().from(runs).where(eq(runs.previousRunId, run.id))).toEqual([]);
      }
    });

    const launch = background.executeAgentInBackground;
    it.each([
      [
        "the launch",
        () =>
          spyOn(background, "executeAgentInBackground").mockImplementation((input) => {
            launch(input);
            throw new Error("after the run was created");
          }),
      ],
      [
        "the message",
        () => spyOn(conversations, "storeOpening").mockRejectedValue(new Error("no database")),
      ],
    ])("keeps its message once the agent has it, though %s failed next", async (_, fail) => {
      const { run } = await asked([PERIOD]);
      const failing = fail();
      try {
        expect((await chat.post(id, { answer: replyTo(run.id) })).status).toBe(500);
      } finally {
        failing.mockRestore();
      }
      const answering = (await launched()).at(-1)!;
      const kept = (await chat.row(id))!.headRunId!;
      // At once: a message still open would hold the conversation.
      expect(await runEnded(kept)).toMatchObject({ status: "failed" });
      expect(answering).toMatchObject({ previousRunId: run.id, originRunId: kept });
      expect((await entriesOf(kept)).slice(0, 2)).toMatchObject([
        { role: "user", parts: [{ type: "agent_answer", reply: REPLY }] },
        { type: "run_launched", data: { runId: answering.id } },
      ]);
      expect(await runEnded(answering.id)).toMatchObject({ status: "success" });
      expect(await refusalOf(await chat.post(id, { answer: replyTo(run.id) }))).toEqual({
        status: 200,
        turn_id: kept,
        answered: REPLY,
      });
    });

    it("is refused when it does not fit, and the question stays open", async () => {
      const { run } = await asked([PERIOD]);
      const refused = [
        { answers: [] },
        { answers: [{}] },
        { answers: [{ choices: ["Par an"] }] },
        { answers: [{ choices: ["Par mois", "Par trimestre"] }] },
        { answers: [{ choices: ["Par mois"] }], skipped: true },
        { answers: [{ text: "x".repeat(4_001) }] },
        {},
        // Nothing the request says of the agent or of what it asked is taken.
        { ...REPLY, questions: [FORMAT] },
        { ...REPLY, agent: "autre" },
      ];
      for (const reply of refused) {
        const response = await chat.post(id, { answer: replyTo(run.id, reply) });
        expect({ reply, status: response.status }).toMatchObject({ status: 400 });
      }
      await chat.open(id, { answer: replyTo(run.id) });
      expect(await launched()).toHaveLength(2);
    });

    it("is refused for a run this conversation did not launch, whoever's it is", async () => {
      const { run } = await asked([PERIOD]);
      const other = chat.newId();
      await chat.say(other, "bonjour");
      const colleague = await createTestUser();
      await addOrgMember(ctx.orgId, colleague.id, "admin");
      const theirs = chatOf({ ...ctx, user: colleague, cookie: colleague.cookie });
      const theirId = theirs.newId();
      await theirs.say(theirId, "bonjour");
      const missing = { status: 400, param: "answer" };
      const tries: [ReturnType<typeof chatOf>, string, string][] = [
        [chat, other, run.id],
        [chat, chat.newId(), run.id],
        [theirs, theirId, run.id],
        [chat, id, "run_missing"],
      ];
      for (const [door, conversation, runId] of tries) {
        const response = await door.post(conversation, { answer: replyTo(runId) });
        expect(await refusalOf(response)).toMatchObject(missing);
      }
      // A message of the conversation is one of its runs, not one it launched.
      const own = (await chat.row(id))!.headRunId!;
      expect(await refusalOf(await chat.post(id, { answer: replyTo(own) }))).toMatchObject(missing);
    });

    it("gives a second tab the answer that was kept", async () => {
      const { turn, run } = await asked([PERIOD]);
      const first = await chat.open(id, { answer: replyTo(run.id) });
      const second = await chat.post(id, {
        answer: replyTo(run.id, { skipped: true }),
        head_turn_id: turn.id,
      });
      const kept = { status: 200, turn_id: first.id, answered: REPLY };
      expect(await refusalOf(second)).toEqual(kept);
      // Whatever became of the agent's run since.
      await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, run.id));
      expect(await refusalOf(await chat.post(id, { answer: replyTo(run.id) }))).toEqual(kept);
      expect(await launched()).toHaveLength(2);
    });

    it("sent several times at once is one message; the others learn which, or to wait", async () => {
      const { run } = await asked([PERIOD]);
      const replies = [REPLY, { skipped: true }, REPLY, { skipped: true }];
      const responses = await Promise.all(
        replies.map((reply) => chat.post(id, { answer: replyTo(run.id, reply) })),
      );
      const won = responses.findIndex(({ status }) => status === 202);
      const { turn_id } = (await responses[won]!.json()) as { turn_id: string };
      await runEnded(turn_id);
      for (const [i, response] of responses.entries()) {
        if (i === won) continue;
        const body = await response.json();
        if (response.status === 200) expect(body).toEqual({ turn_id, answered: replies[won] });
        else expect(body).toMatchObject({ code: "chat_turn_in_flight" });
      }
      expect(await launched()).toHaveLength(2);
    });

    it("is refused once the agent was answered otherwise, or abandoned", async () => {
      const { run } = await asked([PERIOD], goOn());
      await chat.say(id, "par mois");
      const [, answering] = await launched();
      expect(answering!.previousRunId).toBe(run.id);
      const late = await chat.post(id, { answer: replyTo(run.id) });
      expect(await refusalOf(late)).toMatchObject({
        status: 409,
        code: "run_already_answered",
        answered_by_run_id: answering!.id,
      });

      converse([PERIOD], start("user"));
      await chat.say(id, "un autre bilan");
      const last = (await launched()).at(-1)!;
      expect(last.status).toBe("input_required");
      converse([PERIOD], {
        name: "appstrate_platform__invoke_operation",
        arguments: {
          operation_id: "cancelRun",
          space_id: ctx.defaultSpaceId,
          path_params: { id: last.id },
        },
      });
      await chat.say(id, "laisse tomber");
      const abandoned = await chat.post(id, { answer: replyTo(last.id) });
      expect(await refusalOf(abandoned)).toMatchObject({
        status: 409,
        code: "run_not_awaiting_answer",
      });
    });

    it("is refused once a run launched by none of its messages answered it, or its words are gone", async () => {
      const { run } = await asked([PERIOD]);
      const reply = async () => refusalOf(await chat.post(id, { answer: replyTo(run.id) }));
      const [outside] = await db
        .insert(runs)
        .values({
          id: `run_${crypto.randomUUID()}`,
          orgId: ctx.orgId,
          spaceId: run.spaceId,
          packageId: agentId,
          userId: ctx.user.id,
          previousRunId: run.id,
          status: "success",
        })
        .returning({ id: runs.id });
      expect(await reply()).toMatchObject({ status: 409, code: "run_already_answered" });
      await db.delete(runs).where(eq(runs.id, outside!.id));
      await db.delete(transcriptEntries).where(eq(transcriptEntries.runId, run.id));
      expect(await reply()).toMatchObject({ status: 409, code: "run_not_awaiting_answer" });
      expect(await launched()).toHaveLength(1);
    });
  });

  describe("of two runs of one agent, both waiting", () => {
    const MONTH = { answers: [{ choices: ["Par mois"] }] };
    const QUARTER = { answers: [{ choices: ["Par trimestre"] }] };
    const answersTo = async (run: { id: string }) =>
      (await ofChat()).filter((one) => one.previousRunId === run.id);

    /** Two runs launched in one step, the one started last second. */
    async function twoAsked(calls: Call[], ...then: (Call | Call[] | string)[]) {
      const models = converse([PERIOD], calls, ...then);
      await chat.say(id, "un bilan par client");
      const [first, last] = await ofChat();
      expect([first, last].map((run) => run?.status)).toEqual(["input_required", "input_required"]);
      return { ...models, first: first!, last: last! };
    }
    const twoSaved = () => [start("user"), start("user", { message: { text: "Et l'autre" } })];

    for (const [kind, calls] of [
      ["saved", twoSaved],
      ["inline", () => [inline("Client A"), inline("Client B")]],
    ] as const) {
      it(`gives each run the reply of its own card, agent ${kind}`, async () => {
        const { agent, first, last } = await twoAsked(calls());
        await chat.open(id, { answer: replyTo(first.id, MONTH) });
        expect(await answersTo(first)).toMatchObject([{ status: "success" }]);
        expect(await answersTo(last)).toEqual([]);
        expect(readByAgent(agent)).toEndWith("Chosen: Par mois");
        // The last run of the agent is now the one that answered the other card.
        await chat.open(id, { answer: replyTo(last.id, QUARTER) });
        expect(await answersTo(last)).toMatchObject([{ status: "success" }]);
        expect(await answersTo(first)).toHaveLength(1);
        expect(readByAgent(agent)).toEndWith("Chosen: Par trimestre");
      });
    }

    it("goes on from the last run once the other was given its reply", async () => {
      const { first, last } = await twoAsked(twoSaved());
      await chat.open(id, { answer: replyTo(first.id, MONTH) });
      const [answering] = await answersTo(first);
      script((request): CompletionAnswer => {
        if (!toolNames(request).includes("appstrate_platform__continue_run")) return "Noté.";
        return request.messages.at(-1)!.role === "tool"
          ? "Bien."
          : goOn({ message: "et en PDF ?" });
      });
      await chat.say(id, "et en PDF ?");
      expect(await answersTo(answering!)).toMatchObject([
        { message: { text: "et en PDF ?", files: [] } },
      ]);
      expect(await answersTo(last)).toEqual([]);
    });

    for (const [words, over] of [
      ["the user's words", {}],
      ["the model's `answer`", { answer: MONTH }],
      ["the model's `message`", { message: "par mois" }],
    ] as const) {
      it(`takes ${words} for neither, and says how to name the run`, async () => {
        const { assistant, agent, first, last } = await twoAsked(twoSaved(), goOn(over));
        await chat.say(id, "par mois pour le premier");
        const told = textOf(assistant.at(-1)!.messages.at(-1));
        expect(told).toContain("ambiguous_run_to_answer");
        for (const run of [first, last]) expect(told).toContain(run.id);
        expect(told).toContain(PERIOD.question);
        expect(await ofChat()).toHaveLength(2);

        const named = converse([PERIOD], {
          name: "appstrate_platform__start_run",
          arguments: {
            kind: "answer",
            previous_response_id: first.id,
            answer: MONTH,
            answer_to: "user",
          },
        });
        await chat.say(id, "le premier");
        expect(agent).toHaveLength(2);
        expect(readByAgent(named.agent)).toEndWith("Chosen: Par mois");
        expect(await answersTo(first)).toHaveLength(1);
        expect(await answersTo(last)).toEqual([]);

        // The words typed next may be for the one still waiting, not for the last run of the agent.
        const next = converse([PERIOD], goOn());
        await chat.say(id, "par trimestre");
        expect(textOf(next.assistant.at(-1)!.messages.at(-1))).toContain("ambiguous_run_to_answer");
        expect(await ofChat()).toHaveLength(3);
      });
    }
  });

  describe("in another version of the message that answers it", () => {
    const replacing = async (turnId: string, body: Record<string, unknown> = {}) => ({
      ...body,
      replaces_turn_id: turnId,
      head_turn_id: (await chat.row(id))!.headRunId,
    });
    const over = async (turnId: string, body: Record<string, unknown> = {}) =>
      chat.open(id, await replacing(turnId, body));

    it("takes no reply of the card again: the person learns in which run the agent went on", async () => {
      const { run } = await asked([PERIOD]);
      const first = await chat.open(id, { answer: replyTo(run.id) });
      const [, answering] = await launched();
      for (const body of [{}, { answer: replyTo(run.id, { skipped: true }) }]) {
        const response = await chat.post(id, await replacing(first.id, body));
        expect(await refusalOf(response)).toMatchObject({
          status: 409,
          code: "run_already_answered",
          answered_by_run_id: answering!.id,
        });
      }
      expect((await chat.row(id))!.headRunId).toBe(first.id);
      expect(await launched()).toHaveLength(2);
    });

    it("typed, tells the model in which run the agent went on, and goes on from there", async () => {
      const { run } = await asked([PERIOD], goOn());
      const first = await chat.say(id, "par mois");
      const [, answering] = await launched();
      expect(answering!.previousRunId).toBe(run.id);

      const { assistant } = converse([PERIOD], goOn());
      await over(first.id, { message: messageOf("par trimestre") });
      const told = textOf(assistant.at(-1)!.messages.at(-1));
      expect(told).toContain("run_already_answered");
      expect(told).toContain(`"answered_by_run_id":"${answering!.id}"`);
      // Not the call that was refused, under another name.
      expect(told).not.toContain('"start_run":');
      expect(await launched()).toHaveLength(2);

      converse([PERIOD], start("user", { previous_response_id: answering!.id }));
      await chat.say(id, "alors ?");
      expect((await launched()).at(-1)).toMatchObject({ previousRunId: answering!.id });
    });

    it("is not one of a version whose question was put again", async () => {
      const { turn, run } = await asked([PERIOD], start("user"));
      await over(turn.id);
      const [, other] = await launched();
      expect(other).toMatchObject({ status: "input_required", previousRunId: null });
      expect(await refusalOf(await chat.post(id, { answer: replyTo(run.id) }))).toMatchObject({
        status: 400,
      });
      expect((await chat.post(id, { answer: replyTo(other!.id) })).status).toBe(202);
      await chat.ended(id);
    });
  });

  describe("answered by a message", () => {
    it("is given its text word for word, when it asks one thing", async () => {
      const { agent } = await asked([PERIOD], goOn());
      await chat.say(id, "par semaine plutôt");
      expect(readByAgent(agent)).toEndWith("Written: par semaine plutôt");
    });

    it("is given the answer the model wrote before the text", async () => {
      const { agent } = await asked(
        [PERIOD, FORMAT],
        goOn({ answer: { answers: [{ choices: ["Par mois"] }, { text: "PDF" }] } }),
      );
      const requests = spyOn(getTestApp(), "fetch");
      await chat.say(id, "par mois, en PDF");
      const paths = requests.mock.calls.map(([{ url }]) => new URL(url).pathname);
      requests.mockRestore();
      expect(readByAgent(agent)).toEndWith("Chosen: Par mois\n2. Quel format ?\nWritten: PDF");
      // What the agent takes is read for a file to place alone.
      expect(paths.filter((path) => path.startsWith("/api/packages/agents/"))).toEqual([]);
    });

    it("goes on with the text itself, when it asks several and takes a message", async () => {
      const { agent } = await asked([PERIOD, FORMAT], goOn());
      await chat.say(id, "par mois, en PDF");
      const read = agent.at(-1)!.messages;
      expect(textOf(read.findLast(({ role }) => role === "tool"))).toBe(
        "Answered by the message that follows.",
      );
      expect(textOf(read.at(-1))).toContain("par mois, en PDF");
    });

    it("sends the files of the message with its text", async () => {
      const { assistant } = await asked([PERIOD], goOn());
      const { message } = await fileMessage(ctx, "voici", { name: "a.txt", text: "x" });
      await chat.open(id, { message });
      // This agent has no file field: the refusal says how to answer it all the same.
      expect(textOf(assistant.at(-1)!.messages.at(-1))).toContain("attached_file_not_sent");
    });

    it("is given a file sent alone, when it takes files, and asked for `answer` otherwise", async () => {
      const lone = { name: "relevé.txt", text: "x" };
      const { assistant, agent } = converse(
        [PERIOD],
        start("user", { name: "lecteur" }),
        goOn({ agent: "lecteur" }),
        start("user", { name: "muet", message: undefined }),
        goOn({ agent: "muet" }),
      );
      agentId = await seedServedAgent(ctx, "lecteur", { ...ASKS, message: { attachments: true } });
      await chat.say(id, "fais le bilan");
      await chat.open(id, { message: (await fileMessage(ctx, "", lone)).message });
      const [run, answering] = await launched();
      expect(answering).toMatchObject({
        previousRunId: run!.id,
        status: "success",
        message: { text: "", files: [{ name: "relevé.txt" }] },
      });
      expect(textOf(agent.at(-1)!.messages.at(-1))).toContain("relevé.txt");

      agentId = await seedServedAgent(ctx, "muet", { ...ASKS, message: null });
      await chat.say(id, "et le muet");
      await chat.open(id, { message: (await fileMessage(ctx, "", lone)).message });
      expect(textOf(assistant.at(-1)!.messages.at(-1))).toContain('"arguments":["answer"]');
      expect(await launched()).toHaveLength(1);
    });

    /** A question of an agent whose message takes `takes`, which the model then answers with `over`. */
    async function askedBy(
      kind: string,
      name: string,
      takes: { attachments?: boolean } | null,
      over: Record<string, unknown>,
    ) {
      if (kind === "saved") await seedServedAgent(ctx, name, { ...ASKS, message: takes });
      const _meta = takes && { "dev.appstrate/interaction": { message: takes } };
      const models = converse(
        [PERIOD],
        kind === "saved"
          ? start("user", { name, message: undefined })
          : inline("Fais le bilan", { display_name: name, ...(_meta ? { _meta } : {}) }),
        goOn({ agent: name, ...over }),
      );
      await chat.say(id, "fais le bilan");
      return models;
    }

    it.each(["saved", "inline"])(
      "is given what the model wrote in `message` beside its `answer`, or neither, agent %s",
      async (kind) => {
        const both = { answer: "par mois", message: "Garde la mise en page de mai." };
        const sent = async () => {
          const file = { name: "releve.txt", text: "x" };
          await chat.open(id, { message: (await fileMessage(ctx, "voici", file)).message });
        };
        const { agent } = await askedBy(kind, "lecteur", { attachments: true }, both);
        await sent();
        const [asking, answering] = await ofChat();
        expect(answering).toMatchObject({
          previousRunId: asking!.id,
          status: "success",
          message: { text: both.message, files: [{ name: "releve.txt" }] },
        });
        expect(readByAgent(agent)).toEndWith("Written: par mois");
        expect(textOf(agent.at(-1)!.messages.at(-1))).toContain(both.message);

        const { assistant } = await askedBy(kind, "muet", null, both);
        await sent();
        expect((await ofChat()).slice(2)).toMatchObject([{ status: "input_required" }]);
        const told = textOf(assistant.at(-1)!.messages.at(-1));
        expect(told).toContain("agent_takes_no_message");
        expect(told).toContain("Answer it by a reply alone");
      },
    );

    it.each(["saved", "inline"])(
      "is given the model's `answer`, with the files of the message when it takes some, agent %s",
      async (kind) => {
        const files = [expect.objectContaining({ name: "releve.txt" })];
        for (const [name, takes, reason] of [
          ["lecteur", { attachments: true }, undefined],
          ["texte", {}, "the agent's message takes a text only"],
          ["muet", null, "the agent takes no message"],
        ] as const) {
          const { agent } = await askedBy(kind, name, takes, { answer: "par mois" });
          const { message } = await fileMessage(ctx, "par mois, voici le relevé", {
            name: "releve.txt",
            text: "x",
          });
          const turn = await chat.open(id, { message });

          const [asking, answering] = (await ofChat()).slice(-2);
          expect(answering, name).toMatchObject({ previousRunId: asking!.id, status: "success" });
          expect(answering!.message, name).toEqual(reason ? null : { text: "", files });
          expect(await readRunFilesManifest(answering!.id), name).toEqual(
            reason ? null : { files },
          );
          expect(readByAgent(agent), name).toEndWith("Written: par mois");
          const { response } = toolResult(await entriesOf(turn.id)) as {
            response: { content: { text: string }[] };
          };
          expect(JSON.parse(response.content[0]!.text).files_not_sent, name).toEqual(
            reason && [{ file: "releve.txt", reason }],
          );
        }
      },
    );

    it("shows the agent's next question all the same, when the user must also be told of a file", async () => {
      const { run } = await asked([PERIOD]);
      const assistant: ModelRequest[] = [];
      script((request): CompletionAnswer => {
        if (!toolNames(request).includes("appstrate_platform__continue_run"))
          return { name: "ask_user", arguments: { questions: [FORMAT] } };
        assistant.push(request);
        return request.messages.at(-1)!.role === "tool"
          ? "Votre fichier n'est pas parti."
          : goOn({ answer: "par mois" });
      });
      const { message } = await fileMessage(ctx, "par mois", { name: "a.txt", text: "x" });
      const turn = await chat.open(id, { message });
      const told = textOf(assistant[1]!.messages.at(-1));
      expect(told).toContain("the agent's message takes a text only");
      expect(told).toContain("Tell them only what `files_not_sent` or `warnings` says.");
      expect(toolResult(await entriesOf(turn.id)).response).toMatchObject({ shownToUser: true });
      const [, next] = await launched();
      expect(next).toMatchObject({ previousRunId: run.id, status: "input_required" });
    });

    it("asks the model for `answer` when the agent takes no message", async () => {
      agentId = await seedServedAgent(ctx, "muet", { ...ASKS, message: null });
      const { assistant } = converse(
        [PERIOD, FORMAT],
        start("user", { name: "muet", message: undefined }),
        goOn({ agent: "muet" }),
      );
      await chat.say(id, "fais le bilan");
      await chat.say(id, "par mois, en PDF");
      const told = textOf(assistant.at(-1)!.messages.at(-1));
      expect(told).toContain('"arguments":["answer"]');
      expect(told).toContain("Quel format ?");
      expect(await launched()).toHaveLength(1);
    });

    it("refuses an `answer` to a run that asked nothing", async () => {
      const { run } = await asked([PERIOD], goOn(), goOn({ answer: "oui" }));
      await chat.open(id, { answer: replyTo(run.id) });
      const { assistant } = converse([PERIOD], goOn({ answer: "oui" }));
      await chat.say(id, "merci");
      expect(textOf(assistant.at(-1)!.messages.at(-1))).toContain("run_not_awaiting_answer");
    });
  });

  describe("gone on with in the message that launched it, which brought files", () => {
    type Reply = CompletionAnswer | ((request: ModelRequest) => Call | Promise<Call>);
    /** The agent does `acts`, one for each result it reads, then ends; the assistant gives `replies`. */
    const play = (acts: Call[], ...replies: Reply[]) =>
      script((request) => {
        if (!toolNames(request).includes("appstrate_platform__continue_run")) {
          return acts[request.messages.filter(({ role }) => role === "tool").length] ?? "Lu.";
        }
        const reply = replies.shift()!;
        return typeof reply === "function" ? reply(request) : reply;
      });
    const asking: Call = { name: "ask_user", arguments: { questions: [PERIOD] } };
    const addressOf = (request: ModelRequest, name: string) =>
      new RegExp(`${name} — (appfile://\\S+)`).exec(lastUserText(request))![1]!;
    /** One message for two agents, with a file for each. */
    const sendBoth = async () => {
      const words = "contrat.txt est pour lecteur, salaires.txt pour acheteur seulement";
      const { message } = await fileMessage(ctx, words, { name: "contrat.txt", text: "v1" });
      const other = await fileMessage(ctx, "", { name: "salaires.txt", text: "secret" });
      const parts = [...message.parts, other.message.parts.at(-1)!];
      return chat.open(id, { message: { ...message, parts } });
    };
    /** What a run has to read, by the name of each file. */
    const givenTo = async (run: { id: string }) => {
      const { files } = (await readRunFilesManifest(run.id))!;
      const texts = files.map(async ({ workspace_name: name }) => {
        const bytes = await downloadFile(RUN_WORKSPACE_BUCKET, runWorkspaceFileKey(run.id, name));
        return [name, new TextDecoder().decode(bytes!)];
      });
      return Object.fromEntries(await Promise.all(texts));
    };

    beforeEach(async () => {
      await seedServedAgent(ctx, "lecteur", { ...ASKS, message: { attachments: true } });
    });

    const _meta = { "dev.appstrate/interaction": { message: { attachments: true } } };
    const LAUNCHES: Record<string, (files: string[]) => Call> = {
      saved: (files) => start("you", { name: "lecteur", message: { files } }),
      inline: (files) =>
        inline(
          "Corrige.",
          { display_name: "lecteur", _meta },
          { answer_to: "you", message: { files } },
        ),
      "inline without a message": (context_files) =>
        inline("Corrige.", { display_name: "lecteur" }, { answer_to: "you", context_files }),
    };
    it.each([
      ["saved", "answer"],
      ["saved", "message"],
      ["inline", "answer"],
      ["inline", "message"],
      ["inline without a message", "message"],
    ] as const)(
      "keeps the files it was given then, and its own work: agent %s, by `%s`",
      async (kind, how) => {
        const correct = {
          name: "publish_file",
          arguments: { name: "contrat.txt", content: "v2" },
        };
        play(
          how === "answer" ? [correct, asking] : [correct],
          (request) => LAUNCHES[kind]!([addressOf(request, "contrat.txt")]),
          goOn({ agent: "lecteur", answer_to: "you", [how]: "Par mois" }),
          "Bien.",
          goOn({ agent: "lecteur", answer_to: "you" }),
          "Bien.",
        );
        const turn = await sendBoth();
        const [opening, next] = await ofChat();
        expect(next).toMatchObject({ previousRunId: opening!.id, originRunId: turn.id });
        expect(await givenTo(next!)).toEqual({ "contrat.txt": "v2" });

        // The file of a later message goes.
        const added = { name: "avenant.txt", text: "v1" };
        await chat.open(id, { message: (await fileMessage(ctx, "voici", added)).message });
        const later = (await ofChat()).at(-1)!;
        expect(later).toMatchObject({ previousRunId: next!.id });
        expect(await givenTo(later)).toEqual({ "avenant.txt": "v1", "contrat.txt": "v2" });
      },
    );

    it("is answered by a short `message` too, with nothing said of the files", async () => {
      await seedServedAgent(ctx, "muet", { ...ASKS, message: null });
      const { requests } = play(
        [asking],
        start("you", { name: "muet", message: undefined }),
        goOn({ agent: "muet", answer_to: "you", message: "Par mois" }),
        "Bien.",
      );
      await sendBoth();
      const [opening, next] = await ofChat();
      expect(next).toMatchObject({ previousRunId: opening!.id, status: "success" });
      const told = textOf(requests.at(-1)!.messages.at(-1));
      expect(told).toContain(next!.id);
      expect(told).not.toContain("files_not_sent");
    });

    it.each(["saved", "inline"])(
      "is given another of them by `start_run`, with an answer or a message: agent %s",
      async (kind) => {
        const giving =
          (name: string, args: Record<string, unknown>) => async (request: ModelRequest) => ({
            name: "appstrate_platform__start_run",
            arguments: {
              ...args,
              previous_response_id: (await ofChat()).at(-1)!.id,
              message: { files: [addressOf(request, name)] },
              answer_to: "you",
            },
          });
        const launch =
          kind === "saved"
            ? start("you", { name: "lecteur" })
            : inline("Corrige.", { display_name: "lecteur", _meta }, { answer_to: "you" });
        play(
          [asking],
          launch,
          giving("contrat.txt", { kind: "answer", answer: "Par mois" }),
          giving("salaires.txt", launch.arguments),
          "Bien.",
        );
        await sendBoth();
        const [, answering, next] = await ofChat();
        expect(await givenTo(answering!)).toEqual({ "contrat.txt": "v1" });
        expect(await givenTo(next!)).toEqual({ "contrat.txt": "v1", "salaires.txt": "secret" });
      },
    );
  });

  it("leaves the assistant's own question as it was, asked for the agent", async () => {
    const own = { name: "ask_user", arguments: { questions: [PERIOD] } };
    const { agent } = converse([PERIOD], start("you"));
    await chat.say(id, "fais le bilan");
    const second = converse([PERIOD], own, goOn({ answer: "par mois" }));
    const asking = await chat.say(id, "et alors ?");
    expect(asking.status).toBe("input_required");
    await chat.open(id, {
      answer: { runId: asking.id, answers: [{ choices: ["Par mois"] }] },
    });
    expect(agent).toHaveLength(1);
    expect(readByAgent(second.agent)).toEndWith("Written: par mois");
  });
});
