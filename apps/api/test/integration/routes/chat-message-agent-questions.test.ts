// SPDX-License-Identifier: Apache-2.0

/**
 * A question of an agent the assistant launched: what its model makes of it, and how the person's
 * reply reaches the agent. The platform is the real one, runs included; only the model provider is
 * scripted, the assistant's and the agent's apart.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { runs, transcriptEntries } from "@appstrate/db/schema";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import type { QuestionReply } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { defaultModel } from "../../../src/services/org-models.ts";
import type { TestContext } from "../../helpers/auth.ts";
import { createTestUser, addOrgMember } from "../../helpers/auth.ts";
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
import { seedServedAgent } from "../../helpers/responses-api.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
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
  let agentId: string;
  let uninstall: () => void;
  const script = useChatScript();

  beforeEach(async () => {
    let modelId: string;
    ({ ctx, chat, id, modelId } = await seedChat());
    uninstall = await installRuntimeBoundSystemPackages();
    await defaultModel.setDefault(ctx.orgId, modelId);
    agentId = await seedServedAgent(ctx, "comptable", ASKS);
  });
  afterEach(() => uninstall());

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
      input: { message: "Fais le bilan" },
      answer_to: answerTo,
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
    it("reaches the agent as the person gave it, whatever the assistant's model wrote", async () => {
      const { assistant, agent, turn, run } = await asked(
        [PERIOD],
        goOn({
          message: "Il a dit par trimestre",
          answer: { answers: [{ choices: ["Par trimestre"], text: "et vite" }] },
        }),
      );
      const next = await chat.open(id, { answer: replyTo(run.id) });
      expect(next.previousRunId).toBe(turn.id);
      const [entry] = await entriesOf(next.id);
      expect(entry).toMatchObject({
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
      const read = lastUserText(assistant[1]!);
      expect(read).toContain("Pass it on with `appstrate_platform__continue_run`");
      expect(read).toEndWith("1. Chosen: Par mois\nWritten: depuis janvier");
      expect(readByAgent(agent)).toBe(
        "Answered.\n1. Sur quelle période ?\nChosen: Par mois\nWritten: depuis janvier",
      );
      const [, answering] = await launched();
      expect(answering).toMatchObject({ previousRunId: run.id, status: "success" });
      // What the agent then answers is the person's to read, as after any launch.
      expect(toolResult(await entriesOf(next.id)).response).toMatchObject({ shownToUser: true });
    });

    const otherDoors: [string, (runId: string) => Call][] = [
      [
        "start_run answering otherwise",
        (runId) => ({
          name: "appstrate_platform__start_run",
          arguments: {
            kind: "answer",
            previous_response_id: runId,
            answer: "par trimestre",
            answer_to: "user",
          },
        }),
      ],
      [
        "start_run continuing it with words of its own",
        (runId) => start("user", { previous_response_id: runId, input: { message: "au pif" } }),
      ],
      [
        "the API's own operation",
        (runId) => ({
          name: "appstrate_platform__invoke_operation",
          arguments: {
            operation_id: "answerRun",
            space_id: ctx.defaultSpaceId,
            path_params: { id: runId },
            body: { skipped: true },
          },
        }),
      ],
    ];
    for (const [door, call] of otherDoors) {
      it(`does so through ${door}`, async () => {
        const { agent, run } = await asked([PERIOD]);
        const second = converse([PERIOD], call(run.id));
        await chat.open(id, { answer: replyTo(run.id) });
        const [, answering] = await launched();
        await runEnded(answering!.id);
        expect(agent).toHaveLength(1);
        expect(readByAgent(second.agent)).toBe(
          "Answered.\n1. Sur quelle période ?\nChosen: Par mois\nWritten: depuis janvier",
        );
      });
    }

    it("may be skipped", async () => {
      const { assistant, agent, run } = await asked([PERIOD], goOn());
      await chat.open(id, { answer: replyTo(run.id, { skipped: true }) });
      expect(lastUserText(assistant[1]!)).toEndWith("No answer: the agent goes on without one.");
      expect(readByAgent(agent)).toStartWith("No answer: go on without asking it again.");
    });

    it("is passed on by a later message when its own ended before", async () => {
      const { agent, run } = await asked([PERIOD, FORMAT], "Bien.", goOn());
      const answers = [{ choices: ["Par mois"] }, { text: "PDF" }];
      await chat.open(id, { answer: replyTo(run.id, { answers }) });
      expect(await launched()).toHaveLength(1);
      await chat.say(id, "alors ?");
      expect(readByAgent(agent)).toEndWith("2. Quel format ?\nWritten: PDF");
    });

    for (const [door, call] of [
      ["continue_run", () => goOn({ answer: { answers: [{ choices: ["Par trimestre"] }] } })],
      ["a message of its own", () => goOn({ message: "Par trimestre" })],
      ...otherDoors,
    ] as [string, (runId: string) => Call][]) {
      it(`reaches it unchanged when a later message passes it on by ${door}`, async () => {
        const { run } = await asked([PERIOD], "Bien.");
        await chat.open(id, { answer: replyTo(run.id) });
        expect(await launched()).toHaveLength(1);
        const { assistant, agent } = converse([PERIOD], call(run.id));
        await chat.say(id, "alors ?");
        const [, answering] = await launched();
        await runEnded(answering!.id);
        expect(readByAgent(agent)).toEndWith("Chosen: Par mois\nWritten: depuis janvier");
        if (door.startsWith("the API")) return;
        // What the model wrote in its place was not sent: it is told, and goes on.
        const told = textOf(assistant.at(-1)!.messages.at(-1));
        expect(told).toContain('"reply_sent"');
        expect(told).toContain("depuis janvier");
      });
    }

    it("is refused when it does not fit, and the question stays open", async () => {
      const { run } = await asked([PERIOD], goOn());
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
      const { turn, run } = await asked([PERIOD], goOn());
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
      const { run } = await asked([PERIOD], goOn());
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
    const other = { answers: [{ text: "au pif" }] };
    const inline = (prompt: string): Call => ({
      name: "appstrate_platform__start_run",
      arguments: {
        kind: "inline",
        manifest: { display_name: "comptable", ...ASKS },
        prompt,
        space_id: ctx.defaultSpaceId,
        answer_to: "user",
      },
    });
    /** Every run of the conversation: each inline one has a package of its own. */
    const ofChat = () =>
      db
        .select()
        .from(runs)
        .where(eq(runs.originChatSessionId, id))
        .orderBy(asc(runs.startedAt), asc(runs.id));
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
    const twoSaved = () => [start("user"), start("user", { input: { message: "Et l'autre" } })];

    for (const [kind, calls] of [
      ["saved", twoSaved],
      ["inline", () => [inline("Client A"), inline("Client B")]],
    ] as const) {
      it(`gives each run the reply of its own card, agent ${kind}`, async () => {
        const { agent, first, last } = await twoAsked(
          calls(),
          goOn({ answer: other }),
          goOn({ answer: other }),
          goOn({ answer: other }),
        );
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

    it("goes on from the last run once the reply was passed on", async () => {
      const { first, last } = await twoAsked(twoSaved());
      let calls = 0;
      script((request): CompletionAnswer => {
        if (!toolNames(request).includes("appstrate_platform__continue_run")) return "Noté.";
        calls += 1;
        if (calls === 1) return goOn({ answer_to: "you" });
        return calls === 2 ? goOn({ message: "et en PDF ?", answer_to: "you" }) : "Bien.";
      });
      await chat.open(id, { answer: replyTo(first.id, MONTH) });
      const [answering] = await answersTo(first);
      expect(await answersTo(answering!)).toMatchObject([{ input: { message: "et en PDF ?" } }]);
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

    it("takes the reply said again, or changed, while the agent was not given it", async () => {
      const { agent, turn, run } = await asked([PERIOD], "Bien.", "Bien.", goOn());
      const first = await chat.open(id, { answer: replyTo(run.id) });
      const again = await over(first.id);
      expect(again.previousRunId).toBe(turn.id);
      expect(await launched()).toHaveLength(1);
      await over(again.id, {
        answer: replyTo(run.id, { answers: [{ choices: ["Par trimestre"] }] }),
      });
      expect(readByAgent(agent)).toEndWith("Chosen: Par trimestre");
      expect(await launched()).toHaveLength(2);
    });

    it("takes none once the agent went on: the person learns in which run", async () => {
      const { run } = await asked([PERIOD], goOn());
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
      await chat.say(id, "par mois, en PDF");
      expect(readByAgent(agent)).toEndWith("Chosen: Par mois\n2. Quel format ?\nWritten: PDF");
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
      expect(told).toContain("an answer to a question holds no file");
      expect(told).toContain(
        "Tell them only what `files_not_sent`, `reply_sent` or `warnings` says.",
      );
      expect(toolResult(await entriesOf(turn.id)).response).toMatchObject({ shownToUser: true });
      const [, next] = await launched();
      expect(next).toMatchObject({ previousRunId: run.id, status: "input_required" });
    });

    it("asks the model for `answer` when the agent takes no message", async () => {
      agentId = await seedServedAgent(ctx, "muet", { ...ASKS, fields: {} });
      const { assistant } = converse(
        [PERIOD, FORMAT],
        start("user", { name: "muet", input: undefined }),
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
