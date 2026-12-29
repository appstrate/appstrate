// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  agentsAloneAnswer,
  chatSourceOf,
  convertChatMessage,
  createChatThread,
  questionsWaiting,
  replyItems,
  resumedBy,
  turnEndOf,
  type AssistantThreadMessage,
  type ChatThreadMessage,
} from "../src/ui/chat-thread.ts";
import { EMPTY_TRANSCRIPT, transcriptReducer } from "@appstrate/ui/transcript/state";
import {
  answerEntry,
  askingRunResponse,
  assistantEntry,
  inTurn,
  questionAskedEntry,
  questionPart,
  stepEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const reply = (messages: readonly ChatThreadMessage[], index: number) =>
  messages[index] as AssistantThreadMessage;

/** The converted content of the reply at `index`. */
function contentOf(messages: readonly ChatThreadMessage[], index: number) {
  const converted = convertChatMessage(messages[index]!);
  return typeof converted.content === "string" ? [] : converted.content;
}

describe("createChatThread", () => {
  it("groups a turn's entries into the reply its turn_end closes", () => {
    const messages = threadOf([
      userEntry("1", "bonjour"),
      assistantEntry("2", [toolCallPart("c1", "search")]),
      toolEntry("3", [toolResponsePart("c1", { hits: 1 })]),
      assistantEntry("4", "voilà"),
      turnEndEntry("5", { model_id: "mdl_a" }),
      userEntry("6", "merci"),
    ]);
    expect(messages.map(({ id, role }) => [id, role])).toEqual([
      ["1", "user"],
      ["reply:1", "assistant"],
      ["6", "user"],
    ]);
    expect(reply(messages, 1).entries.map(({ id }) => id)).toEqual(["2", "3", "4", "5"]);
    expect(turnEndOf(messages[1])?.modelId).toBe("mdl_a");
    expect(turnEndOf(messages[0])).toBeNull();
  });

  it("makes a reply of its own of entries no user message precedes (a run's notice)", () => {
    const messages = threadOf([assistantEntry("1", "le run est fini"), turnEndEntry("2")]);
    expect(messages.map(({ id }) => id)).toEqual(["reply:start"]);
  });

  const woken = [
    userEntry("1", "lance"),
    assistantEntry("2", "lancé"),
    turnEndEntry("3"),
    stepEntry("4", "reprompt", { reason: "runs_ended", runs: [] }),
  ];

  it("draws a woken turn as a running reply of its own", () => {
    const messages = threadOf(woken, { running: true });
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "assistant"]);
    expect([1, 2].map((at) => reply(messages, at).running)).toEqual([false, true]);
    expect(reply(messages, 2).entries.map(({ id }) => id)).toEqual(["4"]);
    expect(messages.map((message) => resumedBy(message)?.id)).toEqual([undefined, undefined, "4"]);
  });

  it("draws a turn an answered change opened the same way", () => {
    const opened = [
      ...woken.slice(0, 3),
      stepEntry("4", "reprompt", { reason: "proposal_answered" }),
    ];
    const messages = threadOf(opened, { running: true });
    expect(messages.map((message) => resumedBy(message)?.id)).toEqual([undefined, undefined, "4"]);
    expect(reply(messages, 2).running).toBe(true);
  });

  it("reads a turn whose process died before it answered as over, woken or a person's", () => {
    for (const entries of [woken, [userEntry("1", "lance"), assistantEntry("2", "je regarde")]]) {
      const last = threadOf(entries, { running: false }).at(-1)!;
      expect(convertChatMessage(last).status).toMatchObject({ type: "complete" });
    }
  });

  it("returns a message equal to the one built before as that same object", () => {
    const build = createChatThread();
    const entries = [userEntry("1", "a"), assistantEntry("2", "b"), turnEndEntry("3")];
    const first = build({ entries, live: [], pending: [], running: false });
    const second = build({
      entries: [...entries, userEntry("4", "c")],
      live: [],
      pending: [],
      running: true,
    });
    expect(second[0]).toBe(first[0]!);
    expect(second[1]).toBe(first[1]!);
    expect(second).toHaveLength(4);
  });

  it("shows a sent message until its stored entry arrives, then the entry alone", () => {
    const sent = { localId: "local_1", parts: [{ type: "text" as const, content: "x" }] };
    const held = [userEntry("5", "x"), turnEndEntry("6")];
    const shown = (userEntryId: string | null, entries: typeof held) =>
      threadOf([...held, ...entries], { pending: [{ ...sent, after: "6", userEntryId }] })
        .filter(({ role }) => role === "user")
        .map(({ id }) => id);
    expect(shown("7", [])).toEqual(["5", "local_1"]);
    expect(shown("7", [userEntry("7", "x")])).toEqual(["5", "7"]);
    // The entry comes before the answer to the send, or another one does.
    expect(shown(null, [])).toEqual(["5", "local_1"]);
    expect(shown(null, [userEntry("7", "x")])).toEqual(["5", "7"]);
    expect(shown(null, [userEntry("7", "y")])).toEqual(["5", "7", "local_1"]);
  });

  it("answers a refused send with a reply that carries its refusal and runs no more", () => {
    const refusal = { status: 429, code: "rate_limited" };
    const messages = threadOf([], {
      pending: [
        {
          localId: "l1",
          parts: [{ type: "text", content: "x" }],
          after: "0",
          userEntryId: null,
          refusal,
        },
      ],
      running: true,
    });
    expect(messages.map(({ id }) => id)).toEqual(["l1", "reply:l1"]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "error",
      error: refusal as never,
    });
  });

  it("names the pending turn a refusal belongs to, and no other reply", () => {
    const messages = threadOf([userEntry("1", "a"), assistantEntry("2", "b"), turnEndEntry("3")], {
      pending: [
        {
          localId: "l1",
          parts: [{ type: "text", content: "x" }],
          after: "0",
          userEntryId: null,
          refusal: { status: 429 },
        },
      ],
    });
    expect(messages.map(({ id }) => id)).toEqual(["1", "reply:1", "l1", "reply:l1"]);
    expect(messages.map(({ refused }) => refused?.localId)).toEqual([
      undefined,
      undefined,
      undefined,
      "l1",
    ]);
  });

  it("draws the reply in flight running, its live message after what it stored", () => {
    const live = [
      {
        message: "k1",
        seq: 1,
        parts: [
          { index: 1, type: "tool_call" as const, content: '{"q":', id: "c2", name: "search" },
          { index: 0, type: "text" as const, content: "je cherche" },
        ],
      },
    ];
    const messages = threadOf([userEntry("1", "cherche"), assistantEntry("2", "d'abord")], {
      live: live as never,
      running: true,
    });
    expect(reply(messages, 1).running).toBe(true);
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "running" });
    expect(contentOf(messages, 1)).toEqual([
      { type: "text", text: "d'abord" },
      { type: "text", text: "je cherche" },
      { type: "data-item", data: { id: "live:k1:1" } },
    ]);
    expect(replyItems(reply(messages, 1)).at(-1)).toMatchObject({ kind: "preparing", count: 1 });
  });

  it("draws a running reply with nothing stored yet under the id its first entry keeps", () => {
    const messages = threadOf([userEntry("1", "salut")], { running: true });
    expect(messages.map(({ id }) => id)).toEqual(["1", "reply:1"]);
    expect(threadOf([userEntry("1", "salut"), assistantEntry("2", "…")]).at(-1)?.id).toBe(
      "reply:1",
    );
  });
});

describe("convertChatMessage", () => {
  it("converts a user message: text, agent launch, files as attachments", () => {
    const [message] = threadOf([
      userEntry("1", [
        { type: "text", content: "lance-le" },
        { type: "agent_launch", name: "report", title: "Rapport", instructions: "…" },
        {
          type: "file",
          uri: "appfile://file_abcd1234",
          mime_type: "image/png",
          name: "a.png",
          spaceId: "spc_me",
        },
        { type: "integration_resumed", packageId: "@acme/gmail" },
      ]),
    ]);
    const converted = convertChatMessage(message!);
    expect(converted.content).toEqual([
      { type: "text", text: "lance-le" },
      { type: "data-agent-prompt", data: { name: "report", title: "Rapport" } },
    ]);
    expect(converted.attachments as unknown).toEqual([
      {
        id: "1:2",
        type: "image",
        name: "a.png",
        contentType: "image/png",
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: "appfile://file_abcd1234",
            mimeType: "image/png",
            filename: "a.png",
            spaceId: "spc_me",
          },
        ],
      },
    ]);
    // The resume is read off the source message.
    expect(chatSourceOf(message)).toBe(message!);
  });

  it("converts a reply to one part per item, in order: a text as its text", () => {
    const call = toolCallPart(
      "c1",
      "invoke_operation",
      { operation_id: "listRuns" },
      { lookup: true },
    );
    const response = toolResponsePart("c1", { ok: true }, { duration_ms: 12 });
    const messages = threadOf([
      userEntry("1", "liste"),
      assistantEntry("2", [{ type: "reasoning", content: "hmm" }, call]),
      toolEntry("3", [response]),
      assistantEntry("4", "fait"),
      turnEndEntry("5"),
    ]);
    const items = replyItems(reply(messages, 1));
    expect(items.map((item) => item.kind)).toEqual(["reasoning", "tool", "message"]);
    expect(contentOf(messages, 1)).toEqual([
      { type: "data-item", data: { id: "2:0" } },
      { type: "data-item", data: { id: "2:1" } },
      { type: "text", text: "fait" },
    ]);
    const tool = items[1];
    expect(tool?.kind === "tool" && tool.lookup && tool.response?.duration_ms).toBe(12);
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "complete", reason: "stop" });
  });

  it("keeps a blank text's place, which assistant-ui would drop", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      assistantEntry("2", [{ type: "text", content: " \n" }]),
      assistantEntry("3", "fin"),
      turnEndEntry("4"),
    ]);
    expect(contentOf(messages, 1)).toEqual([
      { type: "data-item", data: { id: "2:0" } },
      { type: "text", text: "fin" },
    ]);
  });

  it("builds a reply's items once per message", () => {
    const messages = threadOf([userEntry("1", "go"), assistantEntry("2", "ok"), turnEndEntry("3")]);
    expect(replyItems(reply(messages, 1))).toBe(replyItems(reply(messages, 1)));
  });

  it("keeps a call without response running while the turn runs", () => {
    const messages = threadOf(
      [userEntry("1", "lance"), assistantEntry("2", [toolCallPart("c1", "start_run", "raw")])],
      { running: true },
    );
    const [item] = replyItems(reply(messages, 1));
    expect(item).toMatchObject({ kind: "tool", callId: "c1", state: "running" });
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "running" });
  });

  it("keeps every step where it happened, the turn's own end left out", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      stepEntry("2", "compaction", { summary: "…", tokens_before: 9000 }),
      stepEntry("3", "warning", {}, "warn"),
      stepEntry("4", "log", { message: "bookkeeping" }),
      stepEntry("5", "error", { error_category: "rate_limited", retryable: true }, "error"),
      turnEndEntry("6"),
    ]);
    expect(replyItems(reply(messages, 1)).map((item) => item.id)).toEqual(["2", "3", "4", "5"]);
  });

  it("leaves a failed turn's own error to the message's error, never a step", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      stepEntry("2", "error", { error_category: "rate_limited", retryable: true }, "error"),
      turnEndEntry("3", { finish_reason: "error", error_category: "rate_limited" }),
    ]);
    expect(contentOf(messages, 1)).toEqual([]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "error",
    });
  });

  it("says a stopped turn was stopped in its status", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      assistantEntry("2", "début"),
      turnEndEntry("3", { finish_reason: "cancelled" }),
    ]);
    expect(contentOf(messages, 1)).toEqual([{ type: "text", text: "début" }]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "cancelled",
    });
  });
});

describe("a question asked by a run that is no message", () => {
  const FORMAT = { question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] };
  // Of a run, no `turn_end` closes the entries.
  const asking = inTurn(
    "run_1",
    userEntry("1", "fais le bilan"),
    assistantEntry("2", [questionPart("c1", FORMAT)]),
    questionAskedEntry("2.5", "2", "c1"),
  );
  const outcome = { answers: [{ choices: ["PDF"] }] };
  const answer = inTurn("trn_a", answerEntry("3", "c1", outcome));
  const opened = [
    ...answer,
    ...inTurn("trn_a", stepEntry("4", "reprompt", { reason: "question_answered" })),
  ];
  const sent = {
    localId: "l1",
    parts: [
      {
        type: "agent_answer" as const,
        runId: "run_1",
        agent: "",
        questions: [FORMAT],
        reply: outcome,
      },
    ],
    after: "0",
    userEntryId: null,
  };
  const questions = (messages: readonly ChatThreadMessage[]) =>
    messages.flatMap((message) => (message.role === "assistant" ? (message.question ?? []) : []));

  it("waits for its answer", () => {
    expect(questions(threadOf(asking))).toEqual([{ runId: "run_1", phase: "open" }]);
    const notice = inTurn(
      "run_notice_1",
      turnEndEntry("3", {
        run_notice: {
          runId: "run_9",
          spaceId: "spc_a",
          packageId: null,
          status: "success",
          files: [],
        },
      }),
    );
    expect(questions(threadOf([...asking, ...notice]))).toMatchObject([{ phase: "open" }]);
  });

  it("is answered by a message of the person, from its sending to the reply it opens", () => {
    const steps = [
      threadOf(asking, { pending: [sent], running: true }),
      // The answer came before the step the server names it by: it is not drawn twice.
      threadOf([...asking, ...answer], { pending: [sent], running: true }),
      threadOf([...asking, ...opened], {
        pending: [{ ...sent, userEntryId: "4" }],
        running: true,
      }),
      threadOf([
        ...asking,
        ...opened,
        ...inTurn("trn_a", assistantEntry("5", "noté"), turnEndEntry("6")),
      ]),
    ];
    for (const messages of steps) {
      expect(questions(messages)).toMatchObject([{ phase: "answered", reply: outcome }]);
      expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(messages[2]).toMatchObject({ parts: sent.parts });
      expect(reply(messages, 1).running).toBe(false);
    }
    expect(steps.map((messages) => messages[2]!.turnId)).toEqual([null, "trn_a", "trn_a", "trn_a"]);
    expect(steps.map((messages) => reply(messages, 3).running)).toEqual([true, true, true, false]);
    // One reply from the stored answer on: another id would mount it again.
    expect(new Set(steps.slice(1).map((messages) => reply(messages, 3).id)).size).toBe(1);
  });

  it("has no state while its message runs, not yet known to be the one asked", () => {
    const messages = threadOf(asking.slice(0, -1), { running: true });
    expect(questions(messages)).toEqual([]);
    expect(replyItems(reply(messages, 1))).toMatchObject([{ question: true, state: "running" }]);
  });

  describe("beside one whose refusal was lost", () => {
    const LOST = { question: "Pour qui ?" };
    const states = (messages: readonly ChatThreadMessage[]) =>
      replyItems(reply(messages, 1)).flatMap((item) =>
        item.kind === "tool" ? `${item.id} ${item.state}` : [],
      );
    const ended = (...entries: Parameters<typeof inTurn>[1][]) =>
      threadOf([userEntry("1", "fais le bilan"), ...entries, turnEndEntry("9")]);

    it("is alone in waiting: nothing does when the reply went on in plain text", () => {
      const messages = ended(
        assistantEntry("2", [questionPart("c1", LOST)]),
        assistantEntry("4", "Je choisis."),
      );
      expect(questions(messages)).toEqual([]);
      expect(questionsWaiting(messages)).toBe(0);
      expect(states(messages)).toEqual(["2:0 interrupted"]);
    });

    it("is alone in waiting: the first of a message that called twice", () => {
      const messages = ended(
        assistantEntry("2", [questionPart("c1", FORMAT, FORMAT), questionPart("c2", LOST)]),
        questionAskedEntry("4", "2", "c1"),
      );
      expect(questions(messages)).toMatchObject([{ phase: "open" }]);
      expect(questionsWaiting(messages)).toBe(2);
      expect(states(messages)).toEqual(["2:0 handed_over", "2:1 interrupted"]);
    });

    it("is alone in waiting: the later of two calls under one id", () => {
      const messages = ended(
        assistantEntry("2", [questionPart("c1", LOST)]),
        assistantEntry("4", [questionPart("c1", FORMAT, FORMAT)]),
        questionAskedEntry("5", "4", "c1"),
      );
      expect(questions(messages)).toMatchObject([{ phase: "open" }]);
      expect(questionsWaiting(messages)).toBe(2);
      expect(states(messages)).toEqual(["2:0 interrupted", "4:0 handed_over"]);
    });
  });

  it("waits on through the answer to another call of its message that bears its id", () => {
    const entries = inTurn(
      "run_1",
      assistantEntry("2", [toolCallPart("c1", "search"), questionPart("c1", FORMAT)]),
      toolEntry("3", [toolResponsePart("c1", "found")]),
      questionAskedEntry("4", "2", "c1"),
    );
    const messages = threadOf(entries);
    expect(questions(messages)).toEqual([{ runId: "run_1", phase: "open" }]);
    expect(questionsWaiting(messages)).toBe(1);
    expect(replyItems(reply(messages, 0))).toMatchObject([
      { id: "2:0", state: "success" },
      { id: "2:1", question: true, state: "handed_over" },
    ]);
  });

  describe("whose message was cut", () => {
    const cutThen = (
      finish_reason: "error" | "cancelled",
      ...then: Parameters<typeof inTurn>[1][]
    ) =>
      threadOf([
        userEntry("1", "fais le bilan"),
        assistantEntry("2", [questionPart("c0", { question: "Quel for" })], { finish_reason }),
        ...then,
        turnEndEntry("9"),
      ]);

    it("was never asked: the reply that went on in plain text waits for nothing", () => {
      for (const reason of ["error", "cancelled"] as const) {
        const messages = cutThen(reason, assistantEntry("3", "fait"));
        expect(questions(messages)).toEqual([]);
        expect(questionsWaiting(messages)).toBe(0);
      }
    });

    it("leaves the one asked after it waiting", () => {
      const real = assistantEntry("3", [questionPart("c1", FORMAT, { question: "Pour qui ?" })]);
      const messages = cutThen("error", real, questionAskedEntry("4", "3", "c1"));
      expect(questions(messages)).toMatchObject([{ phase: "open" }]);
      expect(questionsWaiting(messages)).toBe(2);
    });
  });

  it("answered, keeps the same messages while the reply is written", () => {
    const build = createChatThread();
    const input = { entries: [...asking, ...opened], live: [], pending: [], running: true };
    const [, asks, answers] = build(input);
    const more = inTurn("trn_a", assistantEntry("5", "noté"));
    const after = build({ ...input, entries: [...input.entries, ...more] });
    expect([after[1] === asks, after[2] === answers]).toEqual([true, true]);
  });

  it("is answered by a plain message, or closed by one that went on without", () => {
    const said = inTurn("trn_b", userEntry("4", "en PDF"));
    const inMessage = inTurn("trn_b", answerEntry("3", "c1", { in_message: true }));
    expect(questions(threadOf([...asking, ...inMessage, ...said]))).toMatchObject([
      { phase: "answered" },
    ]);
    expect(questions(threadOf([...asking, ...said]))).toMatchObject([{ phase: "closed" }]);
  });

  it("holds the answer another run gave it", () => {
    const next = inTurn(
      "run_2",
      answerEntry("3", "c1", outcome),
      userEntry("4", "vas-y"),
      assistantEntry("5", "fait"),
    );
    expect(questions(threadOf([...asking, ...next]))).toMatchObject([{ phase: "answered" }]);
  });
});

describe("a question of an agent the assistant launched", () => {
  const PERIOD = { question: "Quelle période ?", choices: [{ label: "Mois" }, { label: "Année" }] };
  const launching = (call: string, runId: string) => [
    assistantEntry("2", [toolCallPart(call, "start_run")]),
    stepEntry("3", "run_launched", { tool_call_id: call, runId, spaceId: "s", packageId: "@a/b" }),
  ];
  const asking = (shown = true) =>
    inTurn(
      "trn_q",
      userEntry("1", "bilan"),
      ...launching("c1", "run_1"),
      toolEntry("4", [toolResponsePart("c1", askingRunResponse("run_1", [PERIOD], shown))]),
      turnEndEntry("5"),
    );
  const reply = { answers: [{ choices: ["Mois"] }] };
  const part = { type: "agent_answer" as const, agent: "Bilan", questions: [PERIOD], reply };
  const replying = (runId: string) =>
    inTurn(
      "trn_a",
      userEntry("6", [{ ...part, runId }]),
      assistantEntry("7", "envoyé"),
      turnEndEntry("8"),
    );
  const asksOf = (messages: readonly ChatThreadMessage[]) =>
    messages.flatMap((message) =>
      message.role === "assistant" ? (message.agentQuestions ?? []) : [],
    );

  it("waits on the message that shows it, past those that follow", () => {
    const later = inTurn("trn_b", userEntry("6", "et ?"));
    const open = [{ runId: "run_1", phase: "open" as const }];
    expect(asksOf(threadOf(asking()))).toEqual(open);
    expect(asksOf(threadOf([...asking(), ...later]))).toEqual(open);
  });

  it("put to the assistant, is none of the person's", () => {
    const messages = threadOf(asking(false));
    expect(asksOf(messages)).toEqual([]);
    expect(agentsAloneAnswer(messages.at(-1))).toBe(false);
  });

  it("speaks for itself: the reply names no model", () => {
    expect(agentsAloneAnswer(threadOf(asking()).at(-1))).toBe(true);
  });

  it("is answered by the message that holds the reply, in the place it had while sent", () => {
    const parts = [{ ...part, runId: "run_1" }];
    const messages = threadOf([...asking(), ...replying("run_1")]);
    const sending = threadOf(asking(), {
      pending: [{ localId: "l1", parts, after: "0", userEntryId: null }],
      running: true,
    });
    for (const shown of [sending, messages]) {
      expect(shown.map(({ role }) => role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(shown[2]).toMatchObject({ parts });
      expect(asksOf(shown)).toEqual([{ runId: "run_1", phase: "answered", reply: part.reply }]);
    }
    expect(convertChatMessage(messages[2]!).content).toEqual([{ type: "text", text: "Mois" }]);
  });

  it("stays open past the reply given to another agent", () => {
    const other = threadOf([...asking(), ...replying("run_9")]);
    expect(asksOf(other)).toMatchObject([{ phase: "open" }]);
  });
});

describe("a reply whose settled frame was lost", () => {
  it("is not running once its stored entry arrived and the server says idle", () => {
    const state = [
      {
        type: "partial" as const,
        partial: {
          turn_id: "trn_1",
          message: "m1",
          seq: 1,
          parts: [{ index: 0, type: "text" as const, content: "Sal" }],
        },
      },
      {
        type: "entries" as const,
        entries: [
          userEntry("1", "salut"),
          assistantEntry("2", "Salut", { message: "m1" }),
          turnEndEntry("3"),
        ],
      },
    ].reduce(transcriptReducer, EMPTY_TRANSCRIPT);
    expect(state.live).toEqual([]);
    const messages = createChatThread()({
      entries: state.entries,
      live: state.live,
      pending: [],
      running: false,
    });
    expect(reply(messages, 1).running).toBe(false);
    expect(messages).toHaveLength(2);
  });

  it("does not hand the fragment of a cancelled answer to the next turn's reply", () => {
    const state = [
      {
        type: "partial" as const,
        partial: {
          turn_id: "trn_1",
          message: "m1",
          seq: 1,
          parts: [{ index: 0, type: "text" as const, content: "cut sho" }],
        },
      },
      {
        type: "entries" as const,
        entries: [
          userEntry("1", "first"),
          turnEndEntry("2", { finish_reason: "cancelled" }),
          { ...userEntry("3", "second"), turn_id: "trn_2" },
        ],
      },
    ].reduce(transcriptReducer, EMPTY_TRANSCRIPT);
    const messages = createChatThread()({
      entries: state.entries,
      live: state.live,
      pending: [],
      running: true,
    });
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(reply(messages, 3).live).toEqual([]);
  });
});
