// SPDX-License-Identifier: Apache-2.0

/**
 * A send refused because another turn took the conversation first (ended runs start one on their
 * own): it goes back in the queue whole and leaves once that turn ends. The runtime and the queue's
 * flush are the page's own, mounted without its DOM, over a scripted `POST /chat`. The agent a
 * retry launches is read off that same runtime.
 */

import { afterEach, beforeAll, describe, expect, it, jest } from "bun:test";
import { act } from "react";
import type { CompleteAttachment } from "@assistant-ui/react";
import { QueryClient } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { AGENT_DIRECTIVE, serializeDirective } from "@appstrate/shared-types/chat/directives";
import { agentOfTurn } from "../src/ui/agent-prompt-part.ts";
import { resumeMessage } from "../src/ui/auth-offer.ts";
import { DraftComposerScope } from "../src/ui/draft-composer.tsx";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { orgSessionsQueryKey } from "../src/ui/sessions.ts";
import { useThreadDraft, type ThreadDraft } from "../src/ui/thread-draft.ts";
import { ThreadDraftProvider } from "../src/ui/thread-draft-provider.tsx";
import { Thread } from "../src/ui/thread.tsx";
import { NEW_DRAFT_KEY } from "../src/ui/use-conversation-runtime.ts";
import { editDraftKey } from "../src/ui/use-message-edit.ts";
import { sendQueued, useQueueFlush } from "../src/ui/use-queue-flush.ts";
import { givenTo } from "../../ui/test/plain-document.ts";
import { SESSION, conversationHarness, type Page } from "./conversation-fixture.tsx";
import { sessionRow, testDrafts } from "./test-host.ts";
import {
  assistantEntry,
  questionAskedEntry,
  questionPart,
  stepEntry,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const openConversation = conversationHarness();

const AGENT = serializeDirective({ type: AGENT_DIRECTIVE, label: "Rédacteur", id: "run-writer" });
const FILE: CompleteAttachment = {
  id: "att_1",
  type: "document",
  name: "contrat.pdf",
  contentType: "application/pdf",
  status: { type: "complete" },
  content: [
    { type: "file", data: "upload://upl_1", mimeType: "application/pdf", filename: "contrat.pdf" },
  ],
};

class Refused extends Error {
  readonly status: number;
  constructor(readonly code: string) {
    super(code);
    this.status = code === "message_too_large" ? 400 : 409;
  }
}

/** In place of a refusal's code: the send's answer never reaches the page. */
const LOST = "";

/** What the thread does by itself, and its composer, for `drawn`. */
function Inside({ page, drawn }: { page: Page; drawn: (draft: ThreadDraft) => void }) {
  useQueueFlush(page.messageQueue);
  drawn(useThreadDraft());
  return null;
}

const ANSWERED = [userEntry("1", "lance"), assistantEntry("2", "lancé"), turnEndEntry("3")];

/** To a send: the code it is refused with, the server's own response, or nothing for one accepted. */
type Answer = string | Response | undefined | Promise<string | undefined>;
type Entries = PublicTranscriptEntry[];

/** The open conversation, after one answered turn; `refusals` answer its first sends, `undefined` for one accepted. */
const open = (...refusals: Answer[]) => openAs({ entries: ANSWERED }, ...refusals);

async function openAs(
  {
    stored = async () => [],
    ...given
  }: Omit<Parameters<typeof openConversation>[0], "answer"> & {
    /** The server's transcript, for a page that reads what it missed. */
    stored?: () => Promise<Entries>;
  },
  ...refusals: Answer[]
) {
  const sent: { text: string; files: unknown[]; metadata: unknown; agents: unknown[] }[] = [];
  const stops: string[] = [];
  let readings = 0;
  let draft!: ThreadDraft;
  const answer = async (path: string, init: RequestInit | undefined) => {
    if (path.endsWith("/stop")) {
      stops.push(path);
      return new Response(null, { status: 204 });
    }
    if (!path.endsWith("/chat")) {
      readings++;
      return Response.json({ object: "list", data: await stored(), hasMore: false });
    }
    // An answer has none, nor what is tried again.
    const { message: { parts, metadata } = { parts: [] } } = JSON.parse(String(init?.body)) as {
      message?: { parts: Record<string, unknown>[]; metadata?: unknown };
    };
    sent.push({
      text: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      files: parts.filter((part) => part.type === "file").map((part) => part.url),
      agents: parts
        .filter((part) => part.type !== "text" && part.type !== "file")
        .map((part) => part.data),
      metadata,
    });
    const code = await refusals.shift();
    if (code instanceof Response) return code;
    if (code === LOST) throw new TypeError("network error");
    if (code) throw new Refused(code);
    return Response.json({ user_entry_id: "100", uploads: [] }, { status: 202 });
  };

  const conversation = await openConversation({
    answer,
    children: (page) => (
      <ThreadDraftProvider draftKey={page.draftKey} queue={page.messageQueue}>
        <Inside page={page} drawn={(now) => (draft = now)} />
      </ThreadDraftProvider>
    ),
    ...given,
  });
  const { page, sources } = conversation;
  return {
    ...conversation,
    sent,
    stops,
    /** How many times the server's transcript was read. */
    readings: () => readings,
    send: (message: Parameters<ReturnType<Page["aui"]["thread"]>["append"]>[0]) =>
      conversation.act(() => page.aui.thread().append(message)),
    /** Enter, in its composer. */
    submit: () => conversation.act(() => draft.composer.submit()),
    /** « Envoyer la file ». */
    sendQueue: () => conversation.act(() => sendQueued(page.aui, page.messageQueue)),
    queued: () => page.messageQueue.getSnapshot().items.map((item) => item.text),
    userMessages: () => sources().filter((message) => message.role === "user").length,
    showsRefusal: () => sources().some((message) => message.refused),
  };
}

const text = (content: string) => ({ content: [{ type: "text" as const, text: content }] });
/** A message with a file, what the server stores of it, and what a box that holds it says. */
const message = { ...text("compare-les"), attachments: [FILE] };
const STORED = [
  { type: "text" as const, content: "compare-les" },
  {
    type: "file" as const,
    uri: "appfile://file_1",
    name: "contrat.pdf",
    mime_type: "application/pdf",
  },
];
const WRITTEN = ["compare-les", "contrat.pdf"];
const wokenTurn = [
  stepEntry("10", "reprompt", { reason: "runs_ended", runs: [{ id: "run_1" }] }),
  assistantEntry("11", "le run est fini"),
];
const IN_FLIGHT = "chat_turn_in_flight";

describe("a send refused because a turn is in flight", () => {
  it("waits in the queue with no error, and leaves once when that turn ends", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual(["et ceci"]);
    expect(c.userMessages()).toBe(1);
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);

    await c.receive(...wokenTurn);
    expect(c.sent).toHaveLength(1);
    await c.receive(turnEndEntry("12"));
    expect(c.sent.map((send) => send.text)).toEqual(["et ceci", "et ceci"]);
    expect(c.queued()).toEqual([]);

    await c.receive(userEntry("100", "et ceci"), assistantEntry("101", "vu"), turnEndEntry("102"));
    expect(c.sent).toHaveLength(2);
    expect(c.running()).toBe(false);
  });

  it("is sent again once per turn it meets, never in a loop", async () => {
    const c = await open(IN_FLIGHT, IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.receive(...wokenTurn, turnEndEntry("12"));
    await c.receive();
    expect(c.sent).toHaveLength(2);
    expect(c.queued()).toEqual(["et ceci"]);
    await c.receive(stepEntry("13", "reprompt", { reason: "runs_ended" }), turnEndEntry("14"));
    expect(c.sent).toHaveLength(3);
    expect(c.queued()).toEqual([]);
  });

  it("goes before what was queued since, and joins it", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("un"));
    await c.act(() => c.page.messageQueue.add("deux"));
    expect(c.queued()).toEqual(["un", "deux"]);
    await c.receive(...wokenTurn, turnEndEntry("12"));
    expect(c.sent[1]!.text).toBe("un\n\ndeux");
  });

  for (const [name, message] of [
    ["its files", { ...text("lis-le"), attachments: [FILE] }],
    ["the agent it launches", text(`${AGENT} résume`)],
    [
      "a connect card's resume",
      resumeMessage({ packageId: "@acme/gmail", name: "Gmail" }, "Connecté, continue."),
    ],
  ] as const) {
    it(`keeps ${name}, and leaves alone`, async () => {
      const c = await open(IN_FLIGHT);
      await c.send(message);
      await c.act(() => c.page.messageQueue.add("après"));
      await c.receive(...wokenTurn, turnEndEntry("12"));
      expect(c.sent).toHaveLength(2);
      expect(c.sent[1]).toEqual(c.sent[0]!);
      expect(c.queued()).toEqual(["après"]);
      const [first] = c.sent;
      expect([first!.files, first!.agents, first!.metadata]).not.toEqual([[], [], undefined]);

      await c.receive(userEntry("100", "x"), turnEndEntry("102"));
      expect(c.sent[2]!.text).toBe("après");
    });
  }

  it("is held, not sent, once the person stops that turn", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.act(() => c.page.aui.thread().cancelRun());
    expect(c.stops).toHaveLength(1);
    await c.receive(...wokenTurn, turnEndEntry("12", { finish_reason: "cancelled" }));
    expect(c.running()).toBe(false);
    expect(c.sent).toHaveLength(1);
    expect(c.queued()).toEqual(["et ceci"]);
  });

  it("is a refused send as before for any other reason", async () => {
    const c = await open("chat_turn_scope_changed");
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual([]);
    expect(c.showsRefusal()).toBe(true);
    expect(c.running()).toBe(false);
  });
});

describe("what is queued behind a message that does not leave", () => {
  it.each(["chat_capacity", LOST])(
    "waits for its person, and leaves by itself once that message is answered: « %s »",
    async (code) => {
      const answer = Promise.withResolvers<string>();
      const c = await open(answer.promise);
      await c.send(message);
      await c.act(() => c.page.messageQueue.add("et ceci"));
      await c.act(() => answer.resolve(code));
      expect([c.running(), c.showsRefusal(), c.queued()]).toEqual([false, true, ["et ceci"]]);
      expect(c.sent).toHaveLength(1);

      await resend(c);
      await c.receive(userEntry("100", STORED), turnEndEntry("102"));
      expect(c.sent.map((send) => send.text)).toEqual(["compare-les", "compare-les", "et ceci"]);
      expect(c.queued()).toEqual([]);
    },
  );
});

describe("what is written while a turn runs", () => {
  it("joins the queue, or waits in its box when it launches an agent", async () => {
    const c = await open();
    await c.receive(...wokenTurn);
    for (const written of ["et ceci", `${AGENT} résume`]) {
      await c.act(() => c.drafts.write(SESSION, written, null));
      await c.submit();
    }
    expect([c.queued(), c.written()]).toEqual([["et ceci"], [`${AGENT} résume`]]);

    await c.receive(turnEndEntry("12"));
    await c.receive(userEntry("100", "et ceci"), turnEndEntry("102"));
    await c.submit();
    expect(c.sent.map((send) => send.agents.length)).toEqual([0, 1]);
  });
});

describe("the end of a turn", () => {
  it("is what sends a queue, not the thread taking it up at rest or while a turn runs", async () => {
    let queue = createMessageQueue();
    const Flushed = () => {
      useQueueFlush(queue);
      return null;
    };
    const { receive, running } = await openConversation({
      entries: ANSWERED,
      answer: () => new Response(),
      children: () => <Flushed />,
    });
    for (const turn of [[], wokenTurn]) {
      await receive(...turn);
      queue = createMessageQueue();
      queue.add("plus tard");
      await receive();
      expect(running()).toBe(turn.length > 0);
      expect(queue.getSnapshot().items).toEqual([{ text: "plus tard" }]);
    }
  });

  it("lifts the hold of a stop that found nothing queued", async () => {
    const c = await open();
    await c.receive(...wokenTurn);
    await c.act(() => c.page.aui.thread().cancelRun());
    await c.receive(turnEndEntry("12", { finish_reason: "cancelled" }));
    await c.receive(stepEntry("13", "reprompt", { reason: "runs_ended" }));
    await c.act(() => c.page.messageQueue.add("et ceci"));
    await c.receive(turnEndEntry("14"));
    expect(c.sent.map((send) => send.text)).toEqual(["et ceci"]);
  });
});

describe("Escape in the thread's own field", () => {
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  beforeAll(() => void Object.assign(window, { matchMedia: () => media }));

  it("stops the reply that runs, and is left to the page when none does", async () => {
    const c = await openAs({
      entries: ANSWERED,
      children: (page) => <Thread draftKey={page.draftKey} messageQueue={page.messageQueue} />,
    });
    const escape = () => givenTo(c.at, DraftComposerScope)[0]!.escape;
    expect(escape()).toBeUndefined();
    await c.receive(...wokenTurn);
    await c.act(escape()!);
    expect(c.stops).toHaveLength(1);
    await c.receive(turnEndEntry("12", { finish_reason: "cancelled" }));
    expect(escape()).toBeUndefined();
  });
});

describe("two messages on their way", () => {
  it.each([
    ["first to last", [0, 1]],
    ["last to first", [1, 0]],
  ])("keep the conversation running until both are answered, %s", async (_, order) => {
    const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    const c = await open(...answers.map(({ promise }) => promise));
    await c.send(text("un"));
    await c.send(text("deux"));
    const running: boolean[] = [];
    for (const sent of order) {
      await c.act(() => answers[sent]!.resolve("chat_capacity"));
      running.push(c.running());
    }
    expect(running).toEqual([true, false]);
  });

  it("hold what is queued until the first has ended, once the other is refused", async () => {
    const first = Promise.withResolvers<undefined>();
    const c = await open(first.promise, "chat_capacity");
    const held = () => c.page.messageQueue.getSnapshot().held;
    await c.send(text("un"));
    await c.act(() => c.page.messageQueue.add("et ceci"));
    await c.send(text("deux"));
    await c.act(() => first.resolve(undefined));
    expect(held()).toBe(true);
    await c.receive(userEntry("100", "un"), turnEndEntry("102"));
    expect([held(), c.sent.length, c.queued()]).toEqual([false, 2, ["et ceci"]]);
  });
});

describe("an answer to a question that another tab answered", () => {
  afterEach(() => jest.useRealTimers());

  it("lets the conversation rest once the server says so, however long the transcript takes to read", async () => {
    const question = { question: "Format ?", choices: [{ label: "PDF" }, { label: "Word" }] };
    const given = (choice: string) => ({ answers: [{ choices: [choice] }] });
    const queryClient = new QueryClient();
    const row = sessionRow({ id: SESSION, generating: true });
    const c = await openAs(
      {
        queryClient,
        entries: [
          userEntry("1", "en couleur"),
          assistantEntry("2", [questionPart("c1", question)]),
          questionAskedEntry("3", "2", "c1"),
          turnEndEntry("4"),
        ],
        row,
        reload: () => new Promise(() => {}),
      },
      Response.json({ turn_id: "trn_2", answered: given("PDF") }),
    );
    await c.act(() =>
      c.page.path.answer({
        type: "agent_answer",
        runId: "trn_1",
        agent: "",
        questions: [question],
        reply: given("Word"),
      }),
    );
    expect(c.running()).toBe(true);

    jest.useFakeTimers();
    const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
    row.generating = false;
    await act(() => queryClient.invalidateQueries({ queryKey: orgSessionsQueryKey("org_1") }));
    // What was read is drawn, then believed after five seconds.
    await pass(100);
    await pass(10_000);
    jest.useRealTimers();
    expect([c.running(), c.userMessages()]).toEqual([false, 2]);
    await c.act(() => c.drafts.write(SESSION, "et ceci", null));
    await c.submit();
    expect([c.sent.at(-1)!.text, c.queued()]).toEqual(["et ceci", []]);
  });
});

describe("a turn that opens by itself", () => {
  it("runs as soon as the transcript opens it, until its end", async () => {
    const { running, receive } = await open();
    expect(running()).toBe(false);
    await receive(stepEntry("10", "reprompt", { reason: "runs_ended" }));
    expect(running()).toBe(true);
    await receive(assistantEntry("11", "Terminé."), turnEndEntry("12"));
    expect(running()).toBe(false);
  });

  it("runs no more once the server took back the message that opened it", async () => {
    const { running, receive, show } = await open();
    await receive(userEntry("10", "oui"));
    expect(running()).toBe(true);
    await show(ANSWERED);
    expect(running()).toBe(false);
  });
});

const resend = (c: Awaited<ReturnType<typeof open>>) =>
  c.act(() => c.page.path.resend(c.sources().at(-1)!.refused!.localId));

describe("sending a refused message again", () => {
  it("sends it as it was, under the same message", async () => {
    const answer = Promise.withResolvers<undefined>();
    const c = await open("chat_turn_scope_changed", answer.promise);
    await c.send({ ...text("lis-le"), attachments: [FILE] });
    await resend(c);
    expect([c.running(), c.showsRefusal()]).toEqual([true, false]);
    await c.act(() => answer.resolve(undefined));
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]).toEqual(c.sent[0]!);
    expect(c.showsRefusal()).toBe(false);
    expect(c.userMessages()).toBe(2);
  });

  it("sends nothing when the server had stored it, an older message of the same text aside", async () => {
    const readings = [[], [userEntry("4", "lance")]];
    const c = await openAs(
      { entries: ANSWERED, stored: async () => readings.shift()! },
      LOST,
      LOST,
    );
    await c.send(text("lance"));
    for (let retries = 1; retries <= 2; retries++) {
      await resend(c);
      expect(c.sent).toHaveLength(2);
    }
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);
  });

  it("is accepted when the turn that refuses it is its own, its answer lost", async () => {
    const readings = [[], [userEntry("4", STORED)]];
    const c = await openAs(
      { entries: ANSWERED, stored: async () => readings.shift()! },
      LOST,
      IN_FLIGHT,
    );
    await c.send(message);
    await resend(c);
    expect(c.sent).toHaveLength(2);
    expect([c.running(), c.showsRefusal(), c.queued()]).toEqual([true, false, []]);
    await c.receive(userEntry("4", STORED));
    expect(c.userMessages()).toBe(2);
    await c.leave();
    expect(c.written()).toEqual([""]);
  });

  it("stays refused when that turn is not its own", async () => {
    const c = await open(LOST, IN_FLIGHT);
    await c.send(message);
    await resend(c);
    expect([c.showsRefusal(), c.readings(), c.queued()]).toEqual([true, 2, []]);
  });

  it("sends a second resume again, which the stored one of the same words is not", async () => {
    const c = await open(undefined, LOST);
    const resume = resumeMessage({ packageId: "@acme/gmail" }, "Connecté, continue.");
    await c.send(resume);
    await c.send(resume);
    expect(c.sent).toHaveLength(2);
    // As the server stores it, what it resumes first.
    const stored = [
      { type: "integration_resumed" as const, packageId: "@acme/gmail" },
      { type: "text" as const, content: "Connecté, continue." },
    ];
    await c.receive(userEntry("100", stored), turnEndEntry("102"));
    await resend(c);
    expect(c.sent).toHaveLength(3);

    const lost = await open(LOST);
    await lost.send(resume);
    await lost.receive(userEntry("4", stored));
    expect(lost.showsRefusal()).toBe(false);
  });
});

describe("a refused message", () => {
  /** What the box holds of the conversation, opened again on what its page kept. */
  const again = async ({ drafts }: Awaited<ReturnType<typeof open>>, entries = ANSWERED) =>
    (await openAs({ entries, host: { drafts } })).written();

  it.each([
    "quota_exceeded",
    "subscription_blocked",
    "needs_reconnection",
    "model_credential_required",
    "message_too_large",
    "org_deleting",
    "chat_turn_scope_changed",
  ])("goes back to its box when no retry is offered: %s", async (code) => {
    const c = await open(code);
    await c.send(message);
    expect(c.showsRefusal()).toBe(true);
    expect(c.written()).toEqual(WRITTEN);
    expect(c.drafts.get(SESSION).files[0]!.source).toMatchObject({ uri: c.sent[0]!.files[0] });
    await c.leave();
    expect(await again(c)).toEqual(WRITTEN);
  });

  it.each(["chat_capacity", LOST])(
    "stays in the thread with its retry, and in its box once its reader left: « %s »",
    async (code) => {
      const c = await open(code);
      await c.send(message);
      expect([c.showsRefusal(), c.written()]).toEqual([true, [""]]);
      await c.leave();
      expect(await again(c)).toEqual(WRITTEN);
    },
  );

  it("has the models read again: the one it named may be served no more", async () => {
    const queryClient = new QueryClient();
    const models = ["get", "/api/models", { params: { header: { "X-Org-Id": "org_1" } } }];
    queryClient.setQueryData(models, { data: [] });
    const c = await openAs({ entries: ANSWERED, queryClient }, "chat_capacity");
    await c.send(message);
    expect(queryClient.getQueryState(models)!.isInvalidated).toBe(true);
  });

  it("stays in the thread alone while something else is written in its box", async () => {
    const c = await open("quota_exceeded");
    await c.act(() => c.drafts.write(SESSION, "et ceci", null));
    await c.send(message);
    expect([c.showsRefusal(), c.written()]).toEqual([true, ["et ceci"]]);
  });

  it.each<[string, (c: Awaited<ReturnType<typeof open>>) => Promise<unknown>, string]>([
    ["what they wrote since", (c) => c.submit(), "compare-les"],
    [
      "the same text without its file",
      (c) => c.send(text("compare-les")),
      "compare-les\n\net ceci",
    ],
    ["what they queued", (c) => c.sendQueue(), "compare-les\n\net ceci"],
    [
      "an older message again",
      (c) => c.act(() => c.page.path.tryAgain("trn_1")),
      "compare-les\n\net ceci",
    ],
    [
      "an answer to an agent",
      (c) =>
        c.act(() =>
          c.page.path.answer({
            type: "agent_answer",
            runId: "run_1",
            agent: "Veille",
            questions: [{ question: "Format ?", choices: [] }],
            reply: { answers: [{ text: "Word" }] },
          }),
        ),
      "compare-les\n\net ceci",
    ],
  ])(
    "goes back to its box, above what is written, as its person sends %s",
    async (_, next, box) => {
      const c = await open("chat_capacity");
      await c.send(message);
      await c.act(() => {
        c.drafts.write(SESSION, "et ceci", null);
        c.page.messageQueue.add("plus tard");
      });
      await next(c);
      expect(c.sent).toHaveLength(2);
      expect([c.showsRefusal(), c.written()]).toEqual([false, [box, "contrat.pdf"]]);
    },
  );

  it.each([
    ["with its file", message, WRITTEN],
    ["a text alone", text("bonjour"), ["bonjour"]],
  ])(
    "is replaced by the very same sent again, which stays as any other if refused: %s",
    async (_, same, box) => {
      const answer = Promise.withResolvers<string>();
      const c = await open("chat_capacity", answer.promise);
      await c.send(same);
      await c.send(same);
      // A second Enter finds nothing to queue.
      await c.submit();
      expect([c.showsRefusal(), c.written(), c.queued()]).toEqual([false, [""], []]);
      await c.act(() => answer.resolve("chat_capacity"));
      expect([c.showsRefusal(), c.userMessages(), c.written()]).toEqual([true, 2, [""]]);
      await c.leave();
      expect(await again(c)).toEqual(box);
    },
  );

  it.each(["quota_exceeded", "chat_capacity", IN_FLIGHT])(
    "is in no box when a connect card sent it, its words not its person's: %s",
    async (code) => {
      const c = await open(code);
      await c.send(resumeMessage({ packageId: "@acme/gmail" }, "Connecté, continue."));
      await c.leave();
      expect(await again(c)).toEqual([""]);
    },
  );

  it("is over once its person empties the box or sends it again", async () => {
    const emptied = await open("quota_exceeded");
    await emptied.send(message);
    await emptied.act(() => emptied.drafts.end(SESSION));
    await emptied.leave();
    expect(await again(emptied)).toEqual([""]);

    const accepted = await open("chat_capacity");
    await accepted.send(message);
    await resend(accepted);
    await accepted.leave();
    expect(await again(accepted)).toEqual([""]);
  });

  it("is as any accepted once the transcript holds it, its answer lost", async () => {
    const c = await open(LOST);
    await c.send(message);
    await c.receive(userEntry("4", STORED));
    expect([c.showsRefusal(), c.userMessages(), c.running()]).toEqual([false, 2, true]);
    await c.receive(turnEndEntry("5"));
    await c.send(text("puis cela"));
    expect([c.sent.length, c.written()]).toEqual([2, [""]]);
  });

  it("is not in the box once the transcript says the server had stored it", async () => {
    const c = await open(LOST);
    await c.send(message);
    await c.leave();
    expect(await again(c, [userEntry("0", STORED), ...ANSWERED])).toEqual(WRITTEN);
    expect(await again(c, [...ANSWERED, userEntry("4", STORED)])).toEqual([""]);
  });

  it.each([
    ["quota_exceeded", WRITTEN],
    [LOST, [""]],
  ])(
    "is in the box of a new conversation when it was the first of one never begun: « %s »",
    async (code, meanwhile) => {
      const answer = Promise.withResolvers<string>();
      const c = await openAs({ entries: [], isNew: true }, answer.promise);
      await c.send(message);
      expect(c.page.draftKey).toBe(SESSION);
      await c.act(() => answer.resolve(code));
      expect(c.written()).toEqual(meanwhile);
      await c.leave();
      const next = await openAs({ entries: [], isNew: true, host: { drafts: c.drafts } });
      expect(next.page.draftKey).toBe(NEW_DRAFT_KEY);
      expect(next.written()).toEqual(WRITTEN);
      expect(c.drafts.get(SESSION).text).toBe("");
    },
  );

  it.each([
    ["stored", [userEntry("4", "relance")], ""],
    ["not stored", [], "relance"],
  ])(
    "is looked for when it is another version of one, then kept where that one is edited: %s",
    async (_, stored, kept) => {
      const answer = Promise.withResolvers<string>();
      const c = await openAs({ entries: ANSWERED, stored: async () => stored }, answer.promise);
      await c.send({ ...text("relance"), sourceId: "1", parentId: null });
      await c.leave();
      await c.act(() => answer.resolve(LOST));
      expect(c.drafts.get(editDraftKey("trn_1")).text).toBe(kept);
      expect([c.written(), c.readings()]).toEqual([[""], 1]);
    },
  );

  it("ends with the organization, on the page or on its way", async () => {
    const answer = Promise.withResolvers<string>();
    for (const c of [await open("chat_capacity"), await open(answer.promise)]) {
      await c.send(message);
      await c.act(() => c.drafts.clear());
      await c.leave();
      await c.act(() => answer.resolve("quota_exceeded"));
      expect(await again(c)).toEqual([""]);
    }
  });
});

describe.each([
  ["a new conversation", true],
  ["a conversation the server holds", false],
])("a message on its way in %s, its reader gone", (_, isNew) => {
  const entries = isNew ? [] : ANSWERED;
  const NOTHING = [""];
  const WRITING = [NOTHING, ["et ceci"]];
  const WHOLE = ["compare-les\n\npuis cela\n\net ceci", "contrat.pdf"];
  /** What the box of a new conversation holds, then this one's. */
  const boxes = ({ drafts }: Awaited<ReturnType<typeof open>>) =>
    [NEW_DRAFT_KEY, SESSION].map((key) => {
      const { text, files } = drafts.get(key);
      return [text, ...files.map(({ source }) => source.name)];
    });
  const KEPT = [NOTHING, ["puis cela\n\net ceci"]];
  const GIVEN_BACK = isNew ? [WHOLE, NOTHING] : [NOTHING, WHOLE];

  /**
   * The message leaves, « puis cela » waits in the queue and « et ceci » is written under it, and its
   * reader leaves `when` it is answered.
   */
  async function left(when: string, code: string | undefined, stored?: () => Promise<Entries>) {
    const answer = Promise.withResolvers<string | undefined>();
    const c = await openAs({ entries, isNew, stored }, answer.promise);
    await c.send(message);
    await c.act(() => {
      c.page.messageQueue.add("puis cela");
      c.drafts.write(SESSION, "et ceci", null);
    });
    let gone = false;
    const leaves = () => ((gone = true), c.leave());
    const answers = () => c.act(() => answer.resolve(code));
    const steps: Record<string, (() => Promise<unknown>)[]> = {
      before: [leaves, answers],
      // Not drawn yet.
      "right after": [
        () =>
          c.act(async () => {
            answer.resolve(code);
            for (let ticks = 0; ticks < 50; ticks++) await null;
            await c.leave();
          }, 20),
      ],
      after: [answers, leaves],
    };
    for (const step of steps[when]!) {
      expect(boxes(c)).toEqual(gone ? KEPT : WRITING);
      await step();
    }
    return c;
  }

  it.each([
    ["before", IN_FLIGHT],
    ["before", "chat_capacity"],
    ["before", "quota_exceeded"],
    ["right after", "chat_capacity"],
    ["right after", "quota_exceeded"],
    ["after", IN_FLIGHT],
    ["after", "chat_capacity"],
    ["after", "quota_exceeded"],
  ])(
    "comes back above the queue and what was written since, left %s the refusal: %s",
    async (when, code) => {
      const c = await left(when, code);
      expect(boxes(c)).toEqual(GIVEN_BACK);
      expect(c.readings()).toBe(0);
    },
  );

  it("comes back after what it followed, after nothing in the box of a new conversation", async () => {
    const c = await left("before", "chat_capacity");
    expect(c.drafts.get(isNew ? NEW_DRAFT_KEY : SESSION).after).toBe(isNew ? null : "3");
  });

  it("comes back above the queue when it was in its box already", async () => {
    const c = await openAs({ entries, isNew }, "quota_exceeded");
    await c.send(message);
    await c.act(() => c.page.messageQueue.add("puis cela"));
    await c.leave();
    const whole = ["compare-les\n\npuis cela", "contrat.pdf"];
    expect(boxes(c)).toEqual(isNew ? [whole, NOTHING] : [NOTHING, whole]);
  });

  it.each(["before", "right after", "after"])(
    "leaves there the queue and what was written since, accepted: %s",
    async (when) => {
      expect(boxes(await left(when, undefined))).toEqual(KEPT);
    },
  );

  it.each(["before", "after"])(
    "is looked for on the server when its answer was lost, left %s that",
    async (when) => {
      const stored = await left(when, LOST, async () => [userEntry("4", STORED)]);
      expect(boxes(stored)).toEqual(KEPT);
      const unknown = await left(when, LOST);
      expect(boxes(unknown)).toEqual(GIVEN_BACK);
      const unread = await left(when, LOST, () => Promise.reject(new TypeError("network error")));
      expect(boxes(unread)).toEqual(GIVEN_BACK);
      expect([stored, unknown, unread].map((c) => c.readings())).toEqual([1, 1, 1]);
    },
  );

  it.each(["before", "after"])("waits while it is looked for, left %s its answer", async (when) => {
    const reading = Promise.withResolvers<Entries>();
    const c = await left(when, LOST, () => reading.promise);
    expect(boxes(c)).toEqual(KEPT);
    await c.act(() => reading.resolve([]));
    expect(boxes(c)).toEqual(GIVEN_BACK);
  });

  it("does not come back once the organization ended, nor what was written under it", async () => {
    for (const code of ["quota_exceeded", LOST]) {
      const answer = Promise.withResolvers<string>();
      const reading = Promise.withResolvers<Entries>();
      const c = await openAs({ entries, isNew, stored: () => reading.promise }, answer.promise);
      await c.send(message);
      await c.act(() => c.drafts.write(SESSION, "et ceci", null));
      await c.leave();
      if (code === LOST) await c.act(() => answer.resolve(code));
      await c.act(() => c.drafts.clear());
      await c.act(() => c.drafts.write(NEW_DRAFT_KEY, "ailleurs", null));
      await c.act(() => (code === LOST ? reading.resolve([]) : answer.resolve(code)));
      expect(boxes(c)).toEqual([["ailleurs"], NOTHING]);
    }
  });
});

describe("what its reader leaves in the queue", () => {
  /** « et ceci » waits for the end of the turn that answers « un »; `refusal` answers it in turn. */
  async function queued(refusal?: string) {
    const c = await open(undefined, refusal);
    await c.send(text("un"));
    await c.act(() => c.page.messageQueue.add("et ceci"));
    return c;
  }

  it("is in the box once, or on its way, never both", async () => {
    for (const [refusal, box] of [
      ["chat_capacity", "et ceci"],
      [undefined, ""],
    ]) {
      const c = await queued(refusal);
      await c.receive(userEntry("100", "un"), turnEndEntry("102"));
      expect(c.sent.map((send) => send.text)).toEqual(["un", "et ceci"]);
      await c.leave();
      expect(c.written()).toEqual([box!]);
    }
  });

  it("is over once its person took it out, or its organization ended", async () => {
    const removed = await queued();
    await removed.act(() => removed.page.messageQueue.remove(0));
    await removed.leave();
    expect(removed.written()).toEqual([""]);

    const ended = await queued();
    await ended.act(() => ended.drafts.clear());
    await ended.leave();
    expect(ended.written()).toEqual([""]);
  });
});

describe("what its reader writes in the next new conversation", () => {
  it("is below the message that comes back, and alone when it was accepted", async () => {
    for (const [code, whole] of [
      ["chat_capacity", "bonjour\n\net ceci\n\npuis cela"],
      [undefined, "puis cela"],
    ]) {
      const answer = Promise.withResolvers<string | undefined>();
      const c = await openAs({ entries: [], isNew: true }, answer.promise);
      await c.send(text("bonjour"));
      await c.act(() => c.drafts.write(SESSION, "et ceci", null));
      await c.leave();
      await c.act(() => c.drafts.write(NEW_DRAFT_KEY, "puis cela", null));
      await c.act(() => answer.resolve(code));
      expect(c.drafts.get(NEW_DRAFT_KEY).text).toBe(whole!);
    }
  });
});

describe("the files of a message", () => {
  /** As long as `live` asks before it uploads again, and a little more. */
  const LIFE_MS = 60_050;
  /** An open page that uploads as `upload://1`, `upload://2`…, whose `failing`-th upload is refused. */
  async function page(
    { failing, isNew }: { failing?: number; isNew?: boolean } = {},
    ...refusals: string[]
  ) {
    let uploaded = 0;
    const host = testDrafts(async () => {
      if (++uploaded === failing) throw new Error("no network");
      return `upload://${uploaded}`;
    }, LIFE_MS);
    const chosen = new File(["x"], "contrat.pdf");
    const uri = await host.uploads.stage(chosen, "spc_me");
    const [part] = FILE.content;
    const attached = { ...FILE, content: [{ ...part!, data: uri }] } as CompleteAttachment;
    const c = await openAs({ entries: isNew ? [] : ANSWERED, isNew, host }, ...refusals);
    return {
      ...c,
      chosen,
      sendFile: () => c.send({ ...text("lis-le"), attachments: [attached] }),
      overdue: () => c.act(() => {}, 60),
    };
  }
  const files = (c: Awaited<ReturnType<typeof page>>) => c.sent.map((send) => send.files);

  it("leave under the address they were uploaded at while it serves", async () => {
    const c = await page();
    await c.sendFile();
    expect(files(c)).toEqual([["upload://1"]]);
  });

  it("are uploaded again once it no longer does, at the send and at each retry", async () => {
    const c = await page({}, "chat_turn_scope_changed");
    await c.overdue();
    await c.sendFile();
    expect(files(c)).toEqual([["upload://2"]]);
    await c.overdue();
    await resend(c);
    expect(files(c)).toEqual([["upload://2"], ["upload://3"]]);
    expect(c.showsRefusal()).toBe(false);
  });

  it("not uploaded again, leave the message in the thread, to be sent by a retry", async () => {
    const c = await page({ failing: 2 });
    await c.overdue();
    await c.sendFile();
    expect(files(c)).toEqual([]);
    expect([c.showsRefusal(), c.running()]).toEqual([true, false]);
    await resend(c);
    expect(files(c)).toEqual([["upload://3"]]);
  });

  it.each([
    ["a new conversation", true, "chat_capacity", NEW_DRAFT_KEY],
    ["a conversation the server holds", false, "chat_capacity", SESSION],
    ["its queue", false, IN_FLIGHT, SESSION],
  ])("come back as chosen, in the space they are in: %s", async (_, isNew, code, box) => {
    const c = await page({ isNew }, code);
    await c.sendFile();
    await c.leave();
    const [file] = c.drafts.get(box).files;
    expect(file!.source).toBe(c.chosen);
    expect(file!.in).toEqual({ spc_me: { uri: "upload://1" } });
  });
});

describe("the conversation's id, for the address", () => {
  it.each([
    ["once, as the first message of a new conversation leaves", true, [SESSION]],
    ["never, for one the server holds", false, []],
  ])("is told %s", async (_, isNew, told) => {
    const heard: unknown[] = [];
    const c = await openAs(
      { entries: [], isNew, onConversationChange: (id) => heard.push(id) },
      "chat_capacity",
    );
    expect(heard).toEqual([]);
    await c.send(text("bonjour"));
    expect(heard).toEqual(told);
    // Refused, the next ones may still be the one that creates it.
    await resend(c);
    await c.send(text("et ceci"));
    expect(c.sent).toHaveLength(3);
    expect(heard).toEqual(told);
  });
});

describe("the draft of a new conversation", () => {
  it("becomes the conversation's own as its first message leaves", async () => {
    const c = await openAs({ entries: [], isNew: true });
    expect(c.page.draftKey).toBe(NEW_DRAFT_KEY);
    // Sent by a suggestion, beside what is being written.
    await c.act(() => c.drafts.write(NEW_DRAFT_KEY, "et ceci", null));
    await c.send(text("bonjour"));
    expect(c.page.draftKey).toBe(SESSION);
    expect(c.written()).toEqual(["et ceci"]);
    expect(c.drafts.get(NEW_DRAFT_KEY).text).toBe("");
  });

  it("is that one from the start in a conversation the server holds", async () => {
    const c = await openAs({ entries: [] });
    expect(c.page.draftKey).toBe(SESSION);
  });
});

describe("retrying a failed turn", () => {
  const failed = (id: string) => turnEndEntry(id, { finish_reason: "error" });
  const launch = { type: "agent_launch" as const, name: "run-writer", title: "Rédacteur" };

  it("launches the agent of its message again, never for a turn ended runs started", async () => {
    const c = await open();
    await c.receive(userEntry("4", [{ ...launch, instructions: "" }]), failed("5"));
    const agentOfLast = () => agentOfTurn(c.messages(), c.messages()[c.messages().length - 1]!);
    expect(agentOfLast()).toEqual({ name: "run-writer", title: "Rédacteur" });
    await c.receive(...wokenTurn, failed("12"));
    expect(agentOfLast()).toBeNull();
  });
});
