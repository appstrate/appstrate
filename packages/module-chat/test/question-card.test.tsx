// SPDX-License-Identifier: Apache-2.0

/**
 * A question in the thread, the assistant's and that of an agent it launched, in every state the
 * transcript can hold it, and what the person's own messages offer, an answer's among them. Static
 * markup: the clicks are in `answer-edit.test.tsx`, the keyboard and the focus in
 * `e2e/tests/chat/question-card.ui.spec.ts` and `go-back.ui.spec.ts`.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { ChatThreadInput, PendingTurn } from "../src/ui/chat-thread.ts";
import type { RunUpdate } from "../src/ui/run-events.ts";
import {
  ConversationPathProvider,
  INERT_PATH,
  didSomethingSince,
  type ConversationPathActions,
} from "../src/ui/conversation-path.ts";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { ChatHostProvider, ChatTransportProvider } from "../src/ui/runtime-context.ts";
import { Thread } from "../src/ui/thread.tsx";
import { transportOf } from "./fake-request.ts";
import { testHost } from "./test-host.ts";
import {
  ThreadRuntime,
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

const FORMAT = {
  question: "Quel format ?",
  choices: [{ label: "PDF", help: "À imprimer" }, { label: "Word" }],
};
const MONTHS = {
  question: "Quels mois ?",
  choices: [{ label: "Mai" }, { label: "Juin" }],
  multiple: true,
};
const NAME = { question: "Quel nom ?" };

const calls = (...questions: Parameters<typeof questionPart>[1][]) =>
  inTurn(
    "trn_q",
    userEntry("1", "prépare"),
    assistantEntry("2", [questionPart("c1", ...questions)]),
  );
const asked = (...questions: Parameters<typeof questionPart>[1][]) => [
  ...calls(...questions),
  ...inTurn("trn_q", questionAskedEntry("2.5", "2", "c1")),
];
const asks = [...asked(FORMAT), ...inTurn("trn_q", turnEndEntry("3"))];
const answered = (outcome: QuestionOutcome, turn = "trn_a") =>
  inTurn(
    turn,
    answerEntry("4", "c1", outcome),
    stepEntry("5", "reprompt", { reason: "question_answered" }),
  );

const path = (over: Partial<ConversationPathActions> = {}): ConversationPathActions => ({
  ...INERT_PATH,
  locked: false,
  ...over,
});

function render(
  entries: PublicTranscriptEntry[],
  {
    actions = {},
    reader = false,
    rows = [],
    ...input
  }: Partial<Omit<ChatThreadInput, "entries">> & {
    actions?: Partial<ConversationPathActions>;
    reader?: boolean;
    /** The rows of runs already read. */
    rows?: RunUpdate[];
  } = {},
) {
  const host = testHost({
    t: (key, params) => (params ? `${key}:${Object.values(params).join("/")}` : key),
    can: () => !reader,
    canIn: () => !reader,
  });
  const client = new QueryClient();
  for (const row of rows) client.setQueryData(["chat", "run", "org_1", row.id], row);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ChatHostProvider value={host}>
        <ChatTransportProvider value={transportOf(() => ({ "X-Org-Id": "org_1" }))}>
          <ConversationPathProvider value={path({ locked: input.running ?? false, ...actions })}>
            <ThreadRuntime messages={threadOf(entries, input)} isRunning={input.running}>
              <Thread messageQueue={createMessageQueue()} />
            </ThreadRuntime>
          </ConversationPathProvider>
        </ChatTransportProvider>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
  const cards = /<section[^>]*data-testid="question-card".*?<\/section>/gs;
  const card = cards.exec(html)?.[0] ?? "";
  // The person's last message.
  const said = html
    .replaceAll(cards, "")
    .split("group flex flex-col items-end")
    .at(-1)!
    .split("group flex flex-col py-2")[0]!;
  return { html, card, said, phase: /data-phase="(\w+)"/.exec(card)?.[1] };
}

const buttonNamed = (html: string, name: string) =>
  new RegExp(`<button[^>]*(?:aria-label="${name}"[^>]*>|>(?:(?!</button>).)*${name})`).exec(
    html,
  )?.[0];

/** The form is there, whole, with nothing to press nor to fill in. */
function expectOutOfUse(card: string) {
  const controls = card.match(/<(?:button|textarea)[^>]*>/g)!;
  expect(controls.length).toBeGreaterThanOrEqual(3);
  for (const control of controls) expect(control).toContain('disabled=""');
}

/** How many choices are taken on `card`, and what each of its fields holds. */
const filledIn = (card: string) => ({
  checked: card.match(/aria-checked="true"/g)?.length ?? 0,
  words: [...card.matchAll(/<textarea[^>]*>([^<]*)<\/textarea>/g)].map(([, words]) => words),
});

const answerSent = (over: Partial<PendingTurn> = {}): PendingTurn => ({
  localId: "l1",
  parts: [
    {
      type: "agent_answer",
      runId: "trn_q",
      agent: "",
      questions: [FORMAT],
      reply: { answers: [{ choices: ["Word"] }] },
    },
  ],
  after: "0",
  userEntryId: null,
  ...over,
});

describe("a question that waits", () => {
  it("shows who asks, its choices as one radio group, a free answer, and both ways out", () => {
    const { card, phase } = render(asks);
    expect(phase).toBe("open");
    expect(card).toContain("question.title:1");
    expect(card).toContain("Quel format ?");
    expect(card).toContain("À imprimer");
    expect(card.match(/role="radiogroup"/g)).toHaveLength(1);
    expect(card.match(/role="radio"/g)).toHaveLength(2);
    expect(card).toContain("<textarea");
    // Nothing said yet: only « Passer » can be pressed.
    expect(buttonNamed(card, "question.submit")).toContain('disabled=""');
    expect(buttonNamed(card, "question.skip")).not.toContain('disabled=""');
  });

  it("draws several questions at once, several choices as checkboxes, a free one as its field", () => {
    const entries = [...asked(FORMAT, MONTHS, NAME), ...inTurn("trn_q", turnEndEntry("3"))];
    const { card } = render(entries);
    expect(card).toContain("question.title:3");
    expect(card.match(/role="radio"/g)).toHaveLength(2);
    expect(card.match(/role="checkbox"/g)).toHaveLength(2);
    expect(card).toContain("question.several");
    expect(card.match(/<textarea/g)).toHaveLength(3);
    expect(card.match(/<legend/g)).toHaveLength(3);
  });

  it("stays open past a deadline and a run's notice", () => {
    const late = [
      ...asked(FORMAT),
      ...inTurn("trn_q", turnEndEntry("3", { finish_reason: "deadline" })),
    ];
    const notice = inTurn(
      "run_notice_1",
      turnEndEntry("4", {
        run_notice: {
          runId: "run_1",
          spaceId: "spc_a",
          packageId: null,
          status: "success",
          files: [],
        },
      }),
    );
    expect(render(late).phase).toBe("open");
    expect(render([...asks, ...notice]).phase).toBe("open");
  });

  it("is answered on its card when a run asked it, which no `turn_end` closes", () => {
    const { card, phase } = render(asked(FORMAT));
    expect(phase).toBe("open");
    expect(buttonNamed(card, "question.skip")).not.toContain('disabled=""');
  });

  it("is drawn with nothing to press while its message runs", () => {
    const { card, phase } = render(calls(FORMAT), { running: true });
    expect(phase).toBe("waiting");
    expectOutOfUse(card);
  });

  it("is read, not answered, by someone who cannot write", () => {
    const { card } = render(asks, { reader: true });
    expect(card).toContain("Quel format ?");
    expect(card).toContain("PDF");
    expectOutOfUse(card);
  });

  it("is said by the composer, which answers it too", () => {
    const { html } = render(asks, { actions: { asked: 1 } });
    expect(html).toContain("composer.placeholderAnswer");
    expect(render(asks).html).not.toContain("composer.placeholderAnswer");
  });
});

describe("a question answered", () => {
  it("shows at once what is being sent, as the person's message", () => {
    const { card, said, phase } = render(asks, { pending: [answerSent()], running: true });
    expect(phase).toBe("answered");
    expectOutOfUse(card);
    expect(filledIn(card)).toEqual({ checked: 1, words: [""] });
    expect(said).toContain("Quel format ?");
    expect(said).toContain("Word");
    expect(said).not.toContain("question.change");
  });

  it("reads each choice, free words, and what was left out, under its question", () => {
    const entries = [
      ...asked(FORMAT, MONTHS, NAME),
      ...inTurn("trn_q", turnEndEntry("3")),
      ...answered({
        answers: [{ choices: ["PDF"] }, { choices: ["Mai", "Juin"], text: "et août" }, {}],
      }),
      ...inTurn("trn_a", assistantEntry("6", "noté"), turnEndEntry("7")),
    ];
    const { card, said, phase, html } = render(entries);
    expect(phase).toBe("answered");
    // The card stays the form, filled with the answer: what is done with it is on the message.
    expectOutOfUse(card);
    expect(filledIn(card)).toEqual({ checked: 3, words: ["", "et août", ""] });
    for (const absent of ["Mai, Juin", "question.noAnswer", "data-turn"])
      expect(card).not.toContain(absent);
    for (const present of ["Quels mois ?", "Mai, Juin", "et août", "question.noAnswer"])
      expect(said).toContain(present);
    expect(html.match(/data-turn="trn_a"/g)).toHaveLength(1);
    for (const name of ["question.change", "version.tryAgain", "common:btn.copy"])
      expect(buttonNamed(said, name)).toBeDefined();
    expect(html).toContain("noté");
    // Neither what the model reads, nor the step beside the answer.
    expect(html).not.toContain("FOR THE MODEL");
    expect(html).not.toContain("question_answered");
    expect(html).not.toContain("transcript.step.reprompt");
  });

  it("says a skipped one, with nothing to copy", () => {
    const { card, said, phase } = render([
      ...asks,
      ...answered({ skipped: true }),
      ...inTurn("trn_a", turnEndEntry("6")),
    ]);
    expect(phase).toBe("answered");
    expect(card).not.toContain("transcript.question.skipped");
    expect(filledIn(card)).toEqual({ checked: 0, words: [""] });
    expect(said).toContain("transcript.question.skipped");
    expect(buttonNamed(said, "question.change")).toBeDefined();
    expect(buttonNamed(said, "common:btn.copy")).toBeUndefined();
  });

  it("answered by a message, is that message and nothing more", () => {
    const entries = [
      ...asks,
      ...inTurn(
        "trn_a",
        answerEntry("4", "c1", { in_message: true }),
        userEntry("5", "en PDF"),
        turnEndEntry("6"),
      ),
    ];
    const { card, said, html } = render(entries);
    expect(html).not.toContain("transcript.question.inMessage");
    expectOutOfUse(card);
    expect(filledIn(card)).toEqual({ checked: 0, words: [""] });
    expect(said).toContain("en PDF");
    expect(buttonNamed(said, "version.edit")).toBeDefined();
    expect(html.match(/data-turn="trn_a"/g)).toHaveLength(1);
  });

  it("is paired with its own message when a later question takes the same call id", () => {
    const again = [
      ...asks,
      ...answered({ answers: [{ choices: ["PDF"] }] }),
      ...inTurn(
        "trn_a",
        assistantEntry("6", [questionPart("c1", NAME)]),
        questionAskedEntry("6.5", "6", "c1"),
        turnEndEntry("7"),
      ),
    ];
    const phases = [...render(again).html.matchAll(/data-phase="(\w+)"/g)].map(
      ([, phase]) => phase,
    );
    expect(phases).toEqual(["answered", "open"]);
  });

  it("refused, says why on the card and keeps it open", () => {
    const refused = answerSent({ refusal: { status: 429, code: "chat_capacity" } });
    const { card, phase, html } = render(asks, { pending: [refused] });
    expect(phase).toBe("open");
    expect(card).toContain("common:apiError.chat_capacity");
    expect(card).toContain("<form");
    expect(html.match(/role="alert"/g)).toHaveLength(1);
  });
});

describe("a question nobody can answer any more", () => {
  it("left behind by the message that followed, is drawn closed", () => {
    const { card, phase } = render([...asks, ...inTurn("trn_b", userEntry("4", "sinon ?"))]);
    expect(phase).toBe("closed");
    expect(card).toContain("common:apiError.chat_question_closed");
    expectOutOfUse(card);
  });

  it.each(["chat_question_closed", "run_not_awaiting_answer"])(
    "is closed by the server's word: %s",
    (code) => {
      const refused = answerSent({ refusal: { status: 409, code } });
      expect(render(asks, { pending: [refused] }).phase).toBe("closed");
    },
  );

  it("answered in another conversation, says so without naming an agent", () => {
    const refused = answerSent({ refusal: { status: 409, code: "run_already_answered" } });
    const { card, phase } = render(asked(FORMAT), { pending: [refused] });
    expect(phase).toBe("elsewhere");
    expect(card).toContain("common:apiError.run_already_answered");
    expect(card).not.toContain("question.inConversation");
    expectOutOfUse(card);
  });

  it.each(["cancelled", "error", "stop"])(
    "is not drawn when its message ended without asking it: %s",
    (finish_reason) => {
      const end = inTurn("trn_q", turnEndEntry("3", { finish_reason }));
      expect(render([...calls(FORMAT), ...end]).card).toBe("");
    },
  );

  it("is not drawn when its call was refused in the same message", () => {
    const entries = [
      ...calls(FORMAT),
      ...inTurn(
        "trn_q",
        toolEntry("3", [toolResponsePart("c1", "bad arguments", { is_error: true })]),
        assistantEntry("4", "je continue"),
        turnEndEntry("5"),
      ),
    ];
    const { card, html } = render(entries);
    expect(card).toBe("");
    expect(html).toContain("je continue");
  });
});

describe("a question of an agent the assistant launched", () => {
  const launching = (turn = "trn_q") =>
    inTurn(
      turn,
      userEntry("1", "prépare"),
      assistantEntry("2", [toolCallPart("c1", "start_run", { scope: "@acme", name: "digest" })]),
    );
  const shown = (questions = [FORMAT], toPerson = true) => [
    ...launching(),
    ...inTurn(
      "trn_q",
      toolEntry("3", [toolResponsePart("c1", askingRunResponse("run_1", questions, toPerson))]),
      turnEndEntry("4"),
    ),
  ];
  const reply = { answers: [{ choices: ["Word"], text: "en couleur" }] };
  const part = {
    type: "agent_answer" as const,
    runId: "run_1",
    agent: "Digest",
    questions: [FORMAT],
    reply,
  };
  const replied = inTurn(
    "trn_a",
    userEntry("5", [part]),
    assistantEntry("6", "C’est envoyé."),
    turnEndEntry("7"),
  );
  const replySent = (over: Partial<PendingTurn> = {}) => answerSent({ parts: [part], ...over });
  const wentOn = { id: "run_1", status: "input_required", answered: true } as const;
  const abandoned = { id: "run_1", status: "cancelled" } as const;

  it("is put by the agent, with who wrote it, and nothing of the assistant beside it", () => {
    const { html, card, phase } = render(shown());
    expect(phase).toBe("open");
    expect(card).toContain("question.agentTitle:1/@acme/digest");
    expect(card).toContain("question.agentNote");
    expect(card).toContain("Quel format ?");
    expect(buttonNamed(card, "question.skip")).not.toContain('disabled=""');
    expect(html).not.toContain("question.title:");
  });

  it("asked the assistant, has no card", () => {
    expect(render(shown([FORMAT], false)).card).toBe("");
  });

  it("waits on past the messages that follow", () => {
    const later = inTurn("trn_b", userEntry("5", "sinon ?"), turnEndEntry("6"));
    expect(render([...shown(), ...later]).phase).toBe("open");
  });

  it("answered, stays filled with the reply, which is a message of the person", () => {
    const { html, card, said, phase } = render([...shown(), ...replied]);
    expect(phase).toBe("answered");
    expect(card).toContain("question.agentTitle:1/@acme/digest");
    expect(card).toContain("question.agentNote");
    expectOutOfUse(card);
    expect(filledIn(card)).toEqual({ checked: 1, words: ["en couleur"] });
    expect(said).toContain("en couleur");
    expect(html).toContain("C’est envoyé.");
  });

  it("leaves its reply, which the agent has, and its versions, with no way to change it", () => {
    const versions = [{ turn_id: "trn_a", turn_ids: ["trn_a", "trn_c"] }];
    const { said } = render([...shown(), ...replied], { actions: { versions } });
    for (const name of ["version.next", "common:btn.copy"])
      expect(buttonNamed(said, name)).toBeDefined();
    for (const name of ["question.change", "version.tryAgain"])
      expect(buttonNamed(said, name)).toBeUndefined();
  });

  it("whose agent cannot go on, stays open, with why and what fixes it", () => {
    const refusal = {
      status: 409,
      code: "missing_integration_connection",
      errors: [{ field: "integrations.@acme/docs", connect_url: "https://app.example.com/c" }],
    };
    const { card, phase } = render(shown(), { pending: [replySent({ refusal })] });
    expect(phase).toBe("open");
    expect(card).toContain("question.integrationRequired");
    expect(card).toContain('href="https://app.example.com/c"');
  });

  it("answered in the conversation without the card, says so and takes no reply", () => {
    const { card, phase } = render(shown(), { rows: [wentOn] });
    expect(phase).toBe("elsewhere");
    expect(card).toContain("question.inConversation");
    expectOutOfUse(card);
  });

  it("abandoned, says so and takes no reply", () => {
    const { card, phase } = render(shown(), { rows: [abandoned] });
    expect(phase).toBe("closed");
    expect(card).toContain("question.agentClosed");
    expectOutOfUse(card);
  });

  it("of two agents asking at once, is answered under the one replied to and open under the other", () => {
    const asking = inTurn(
      "trn_q",
      userEntry("1", "prépare"),
      assistantEntry("2", [
        toolCallPart("c1", "start_run", { scope: "@acme", name: "digest" }),
        toolCallPart("c3", "start_run", { scope: "@acme", name: "tri" }),
      ]),
      toolEntry("3", [toolResponsePart("c1", askingRunResponse("run_1", [FORMAT]))]),
      toolEntry("4", [toolResponsePart("c3", askingRunResponse("run_3", [NAME]))]),
      turnEndEntry("4.5"),
    );
    const phases = (
      entries: Parameters<typeof render>[0],
      options?: Parameters<typeof render>[1],
    ) =>
      [...render(entries, options).html.matchAll(/data-phase="(\w+)"/g)].map(([, phase]) => phase);
    expect(phases(asking)).toEqual(["open", "open"]);
    const rows = [wentOn, { id: "run_3", status: "input_required" } as const];
    expect(phases([...asking, ...replied], { rows })).toEqual(["answered", "open"]);
  });
});

describe("the person's own message", () => {
  const said = [
    ...inTurn("trn_1", userEntry("1", "bonjour"), assistantEntry("2", "salut"), turnEndEntry("3")),
  ];
  const versions = [{ turn_id: "trn_1", turn_ids: ["trn_0", "trn_1", "trn_9"] }];

  it("can be edited and said again, and has no switch with one version", () => {
    const { html } = render(said);
    expect(buttonNamed(html, "version.edit")).toBeDefined();
    expect(buttonNamed(html, "version.tryAgain")).toBeDefined();
    expect(html).not.toContain('data-testid="version-switch"');
  });

  it("offers nothing of it while a message runs, nor to a reader", () => {
    for (const { html } of [
      render(said, { running: true, actions: { versions } }),
      render(said, { reader: true, actions: { versions, locked: true } }),
    ]) {
      expect(html).not.toContain("version.edit");
      expect(html).not.toContain("version.tryAgain");
      expect(html).toContain("version.position:2/3");
      expect(buttonNamed(html, "version.next")).toContain('disabled=""');
    }
  });

  it("says which version is on screen, and stops at both ends", () => {
    const { html } = render(said, { actions: { versions } });
    expect(html).toContain("2 / 3");
    expect(buttonNamed(html, "version.previous")).not.toContain('disabled=""');
    const first = render(inTurn("trn_0", ...said), { actions: { versions } }).html;
    expect(buttonNamed(first, "version.previous")).toContain('disabled=""');
    expect(buttonNamed(first, "version.next")).not.toContain('disabled=""');
  });

  it("says a version that could not be shown", () => {
    const { html } = render(said, { actions: { versions, failedSwitch: "trn_9" } });
    expect(html).toContain("version.failed");
  });

  it("says under it why another version was refused, and tries again", () => {
    const refused: PendingTurn = {
      localId: "l1",
      parts: [{ type: "text", content: "bonjour" }],
      again: true,
      replaces: "trn_1",
      after: "0",
      userEntryId: null,
      refusal: { status: 409, code: "chat_head_moved" },
    };
    const { html } = render(said, { pending: [refused] });
    expect(html).toContain("common:apiError.chat_head_moved");
    expect(html).toContain("common:btn.retry");
    expect(html).toContain("salut");
  });
});

describe("didSomethingSince", () => {
  const turn = (id: string, ...entries: PublicTranscriptEntry[]) =>
    threadOf([
      ...inTurn("trn_1", userEntry("1", "a"), assistantEntry("2", "b"), turnEndEntry("3")),
      ...inTurn(id, userEntry("10", "c"), ...entries, turnEndEntry("20")),
    ]);
  const call = (
    name: string,
    response: Partial<Parameters<typeof toolResponsePart>[2]>,
    lookup?: true,
  ) => [
    assistantEntry("11", [toolCallPart("c1", name, {}, lookup && { lookup })]),
    toolEntry("12", [toolResponsePart("c1", "ok", response)]),
  ];

  it("is true from a message on, never for what came before it", () => {
    const messages = turn("trn_2", ...call("update_agent", {}));
    expect(didSomethingSince(messages, "trn_1")).toBe(true);
    expect(didSomethingSince(messages, "trn_2")).toBe(true);
    const later = threadOf([
      ...inTurn("trn_1", userEntry("1", "a"), ...call("update_agent", {}), turnEndEntry("15")),
      ...inTurn("trn_2", userEntry("16", "b"), turnEndEntry("17")),
    ]);
    expect(didSomethingSince(later, "trn_2")).toBe(false);
    expect(didSomethingSince(later, "trn_gone")).toBe(false);
  });

  it("counts an agent launched and a file published", () => {
    for (const type of ["run_launched", "file_published"] as const) {
      expect(didSomethingSince(turn("trn_2", stepEntry("11", type)), "trn_2")).toBe(true);
    }
  });

  it("counts neither words, a lookup, a refused call, nor a question", () => {
    expect(didSomethingSince(turn("trn_2", assistantEntry("11", "x")), "trn_2")).toBe(false);
    expect(didSomethingSince(turn("trn_2", ...call("search", {}, true)), "trn_2")).toBe(false);
    expect(didSomethingSince(turn("trn_2", ...call("x", { is_error: true })), "trn_2")).toBe(false);
    const shownAs = (method: string) =>
      turn("trn_2", ...call("invoke_operation", { presentation: { call: "operation", method } }));
    expect(didSomethingSince(shownAs("GET"), "trn_2")).toBe(false);
    expect(didSomethingSince(shownAs("POST"), "trn_2")).toBe(true);
    const question = assistantEntry("11", [questionPart("c1", FORMAT)]);
    expect(didSomethingSince(turn("trn_2", question), "trn_2")).toBe(false);
  });
});
