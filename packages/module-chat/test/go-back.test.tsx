// SPDX-License-Identifier: Apache-2.0

/**
 * Going back in a conversation, by the requests each gesture makes and what the thread shows of
 * them: the runtime is the page's own (`use-conversation-runtime.ts`), mounted without its DOM over
 * a scripted server.
 */

import { describe, expect, it } from "bun:test";
import { act } from "react";
import { ThreadPrimitive, useAui, useAuiState, type CompleteAttachment } from "@assistant-ui/react";
import { QueryClient } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  chatSourceOf,
  type AssistantThreadMessage,
  type UserThreadMessage,
} from "../src/ui/chat-thread.ts";
import type { ChatHost } from "../src/ui/runtime-context.ts";
import { sessionQueryKey } from "../src/ui/sessions.ts";
import { useMessageEdit } from "../src/ui/use-message-edit.ts";
import { CHAT, SESSION, conversationHarness, type Page } from "./conversation-fixture.tsx";
import {
  answerEntry,
  askingRunResponse,
  assistantEntry,
  inTurn,
  questionPart,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";
import { sessionRow } from "./test-host.ts";

const openConversation = conversationHarness();
const HEAD = `${CHAT}/sessions/${SESSION}/head`;

const FILE_PART = {
  type: "file" as const,
  uri: "appfile://file_1",
  mime_type: "application/pdf",
  name: "contrat.pdf",
};
const picked: CompleteAttachment = {
  id: "att_1",
  type: "document",
  name: "devis.pdf",
  contentType: "application/pdf",
  status: { type: "complete" },
  content: [
    { type: "file", data: "upload://upl_1", mimeType: "application/pdf", filename: "devis.pdf" },
  ],
};

const first = inTurn(
  "trn_1",
  userEntry("1", [{ type: "text", content: "lis-le" }, FILE_PART]),
  assistantEntry("2", "lu"),
  turnEndEntry("3"),
);
const second = inTurn(
  "trn_2",
  userEntry("4", "et ?"),
  assistantEntry("5", "voilà"),
  turnEndEntry("6"),
);
const asks = inTurn(
  "trn_q",
  userEntry("7", "prépare"),
  assistantEntry("8", [
    questionPart("c1", { question: "Format ?", choices: [{ label: "PDF" }, { label: "Word" }] }),
  ]),
  turnEndEntry("9"),
);
const answer = inTurn(
  "trn_a",
  answerEntry("10", "c1", { answers: [{ choices: ["PDF"] }] }),
  assistantEntry("11", "noté"),
  turnEndEntry("12"),
);

const refuse = (status: number, code: string) => () => {
  throw Object.assign(new Error(code), { status, code });
};
const accepted =
  (entry = "100") =>
  () =>
    Response.json({ turn_id: "trn_new", user_entry_id: entry, uploads: [] }, { status: 202 });

interface OpenEditor {
  open: () => void;
  composer: () => ReturnType<Page["aui"]["composer"]>;
}

/** The conversation open on `entries`; `answers` are the server's to its sends and switches, in order. */
async function openAs(
  host: Partial<ChatHost>,
  entries: PublicTranscriptEntry[],
  ...answers: (() => Response | Promise<Response>)[]
) {
  const requests: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const reloads: number[] = [];
  let endReload: (held: readonly PublicTranscriptEntry[]) => void = () => {};
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = sessionQueryKey("org_1", SESSION);
  queryClient.setQueryData(key, { id: SESSION, head_turn_id: "trn_read", versions: [] });
  const answer = (path: string, init: RequestInit | undefined) => {
    requests.push({
      method: init?.method ?? "GET",
      path,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return (answers.shift() ?? accepted())();
  };
  /** The person's messages as the thread edits them, by the message each one opens. */
  const editors = new Map<string | null, OpenEditor>();
  function OwnMessage() {
    const aui = useAui();
    const source = useAuiState((s) => chatSourceOf(s.message)) as UserThreadMessage;
    const { open: openEdit } = useMessageEdit(source.refused);
    editors.set(source.turnId, { open: openEdit, composer: () => aui.composer() });
    return null;
  }
  const conversation = await openConversation({
    entries,
    answer,
    host,
    queryClient,
    reload: () => {
      reloads.push(1);
      return new Promise((resolve) => (endReload = resolve));
    },
    children: () => (
      <ThreadPrimitive.Messages
        components={{ UserMessage: OwnMessage, AssistantMessage: () => null }}
      />
    ),
  });
  const { sources } = conversation;
  return {
    ...conversation,
    requests,
    reloads,
    editor: (turnId: string) => {
      const { open, composer } = editors.get(turnId)!;
      const { isEditing, text, attachments } = composer().getState();
      return { open, composer: composer(), isEditing, text, files: attachments.map((a) => a.name) };
    },
    detail: () => queryClient.getQueryData<Record<string, unknown>>(key),
    users: () => sources().filter((m): m is UserThreadMessage => m.role === "user"),
    question: () =>
      sources().find((m): m is AssistantThreadMessage => m.role === "assistant" && !!m.question)
        ?.question,
    /** The reading it asked for ends, on `next` or, failed, on what was held. */
    reread: async (next: PublicTranscriptEntry[] = entries) => {
      await conversation.show(next);
      await act(async () => endReload(next));
    },
    /** What the versions on screen are read from is to be read again. */
    versionsStale: () => queryClient.getQueryState(key)!.isInvalidated,
  };
}
const open = (
  entries: PublicTranscriptEntry[],
  ...answers: (() => Response | Promise<Response>)[]
) => openAs({}, entries, ...answers);
type Open = Awaited<ReturnType<typeof open>>;

/** Edits the message at `index` to `text`, `change`d in its editor as the person would. */
const edit = (c: Open, index: number, text: string, change?: (composer: Editor) => void) =>
  c.act(() => {
    const composer = c.page.runtime.thread.getMessageByIndex(index).composer;
    composer.beginEdit();
    composer.setText(text);
    change?.(composer);
    composer.send();
  });
type Editor = ReturnType<Page["runtime"]["thread"]["getMessageByIndex"]>["composer"];

const partsOf = (request: Open["requests"][number]) =>
  (request.body.message as { parts: Record<string, unknown>[] }).parts;

describe("the message a send follows", () => {
  it("is the last one on screen, named with a plain message too", async () => {
    const c = await open([...first, ...second]);
    await c.act(() => c.page.aui.thread().append("encore"));
    expect(c.requests).toMatchObject([
      { method: "POST", path: CHAT, body: { head_turn_id: "trn_2" } },
    ]);
    expect(c.requests[0]!.body).not.toHaveProperty("replaces_turn_id");
  });

  it("is never a run's notice", async () => {
    const run_notice = {
      runId: "run_1",
      spaceId: "spc_a",
      packageId: null,
      status: "success",
      files: [],
    };
    const c = await open([...first, ...inTurn("run_notice_1", turnEndEntry("4", { run_notice }))]);
    await c.act(() => c.page.aui.thread().append("encore"));
    expect(c.requests[0]!.body.head_turn_id).toBe("trn_1");
  });

  it("is the server's before the first one on screen", async () => {
    const c = await open([]);
    await c.act(() => c.page.aui.thread().append("bonjour"));
    expect(c.requests[0]!.body.head_turn_id).toBe("trn_read");
  });
});

describe("editing a message", () => {
  it("sends another version with its files, and what followed it leaves the thread", async () => {
    const c = await open([...first, ...second]);
    await edit(c, 0, "relis-le");
    const [sent] = c.requests;
    expect(sent!.body).toMatchObject({ head_turn_id: "trn_2", replaces_turn_id: "trn_1" });
    expect(partsOf(sent!)).toMatchObject([
      { type: "text", text: "relis-le" },
      { type: "file", url: "appfile://file_1", filename: "contrat.pdf" },
    ]);
    expect(c.users().map(({ parts }) => parts[0])).toEqual([{ type: "text", content: "relis-le" }]);
    expect(c.running()).toBe(true);
    // The path changed: it is read again.
    expect(c.reloads).toHaveLength(1);

    await c.show(
      inTurn(
        "trn_new",
        userEntry("100", "relis-le"),
        assistantEntry("101", "relu"),
        turnEndEntry("102"),
      ),
    );
    expect(c.sources().map(({ turnId }) => turnId)).toEqual(["trn_new", "trn_new"]);
    expect(c.running()).toBe(false);

    // The version it replaced, shown again, is not taken for one still to be stored.
    await c.show([...first, ...second]);
    expect(c.users().map(({ turnId }) => turnId)).toEqual(["trn_1", "trn_2"]);
  });

  it("removes a file and adds one", async () => {
    const c = await open(first);
    const composer = () => c.page.runtime.thread.getMessageByIndex(0).composer;
    await c.act(() => composer().beginEdit());
    await c.act(() => void composer().getAttachmentByIndex(0).remove());
    await c.act(() => void composer().addAttachment(picked));
    await c.act(() => composer().send());
    expect(partsOf(c.requests[0]!)).toMatchObject([
      { type: "text", text: "lis-le" },
      { type: "file", url: "upload://upl_1", filename: "devis.pdf" },
    ]);
  });

  it.each([
    ["the head moved in another tab", refuse(409, "chat_head_moved"), 1],
    [
      "the network was cut",
      () => {
        throw new TypeError("network error");
      },
      0,
    ],
    ["the chat is full", refuse(429, "chat_capacity"), 0],
  ])("keeps the thread and what was typed when %s", async (_, refusal, reloads) => {
    const c = await open([...first, ...second], refusal);
    await edit(c, 0, "relis-le");
    expect(c.users().map(({ turnId }) => turnId)).toEqual(["trn_1", "trn_2"]);
    const { refused } = c.users()[0]!;
    expect(refused?.append?.content).toMatchObject([{ type: "text", text: "relis-le" }]);
    expect(refused?.refusal).toBeDefined();
    expect(c.running()).toBe(false);
    expect(c.reloads).toHaveLength(reloads);

    await c.act(() => c.page.path.dismiss(refused!.localId));
    expect(c.users()[0]!.refused).toBeUndefined();
  });

  it("forgets a refused version once its message left the thread", async () => {
    const c = await open([...first, ...second], refuse(409, "chat_head_moved"));
    await edit(c, 2, "et donc ?");
    await c.show(first);
    expect(c.sources()).toHaveLength(2);
    await c.show([...first, ...second]);
    expect(c.users()[1]!.refused).toBeUndefined();
  });

  it("hands the draft of a message that left the thread to the composer, beside what it holds", async () => {
    const c = await open(first);
    await c.act(() => c.page.runtime.thread.composer.setText("déjà là"));
    await c.act(() => c.page.path.keepDraft({ text: "et donc ?", attachments: [picked] }));
    const { text, attachments } = c.page.runtime.thread.composer.getState();
    expect(text).toBe("déjà là\n\net donc ?");
    expect(attachments.map(({ name }) => name)).toEqual(["devis.pdf"]);
    expect(c.page.path.draftKept).toBe(true);

    await c.act(() => c.page.aui.thread().append("autre"));
    expect(c.page.path.draftKept).toBe(false);
  });
});

describe("the draft of a message that left the thread", () => {
  it("is kept whole when what took its place holds another file", async () => {
    const c = await open(first);
    await c.act(() => c.page.path.keepDraft({ text: "lis-le", attachments: [picked] }));
    const { text, attachments } = c.page.runtime.thread.composer.getState();
    expect(text).toBe("lis-le");
    expect(attachments.map(({ name }) => name)).toEqual(["devis.pdf"]);
  });

  it("is dropped when this very text and file took its place", async () => {
    const c = await open(first);
    const same = { ...picked, name: "contrat.pdf" };
    await c.act(() => c.page.path.keepDraft({ text: "lis-le", attachments: [same] }));
    expect(c.page.runtime.thread.composer.getState().text).toBe("");
    expect(c.page.path.draftKept).toBe(false);
  });
});

describe("the form of an edited message", () => {
  const cut = () => {
    throw new TypeError("network error");
  };
  const twoFiles = inTurn(
    "trn_1",
    userEntry("1", [
      { type: "text", content: "lis-les" },
      FILE_PART,
      { ...FILE_PART, uri: "appfile://file_2", name: "annexe.pdf" },
    ]),
    assistantEntry("2", "lu"),
    turnEndEntry("3"),
  );
  const filesOf = (request: Open["requests"][number]) =>
    partsOf(request).flatMap(({ type, filename }) => (type === "file" ? [filename] : []));

  it("holds each file once after each refusal", async () => {
    const c = await open([...first, ...second], cut, cut);
    await c.act(() => c.editor("trn_1").open());
    for (let refusals = 1; refusals <= 2; refusals++) {
      await c.act(() => c.editor("trn_1").composer.setText(`relis-le ${refusals}`));
      await c.act(() => c.editor("trn_1").composer.send());
      expect(c.editor("trn_1")).toMatchObject({
        isEditing: true,
        text: `relis-le ${refusals}`,
        files: ["contrat.pdf"],
      });
    }
    await c.act(() => c.editor("trn_1").composer.send());
    expect(c.requests.map(filesOf)).toEqual([["contrat.pdf"], ["contrat.pdf"], ["contrat.pdf"]]);
  });

  it("holds after a refusal neither the file taken out nor another order", async () => {
    const c = await open(twoFiles, cut);
    await c.act(() => c.editor("trn_1").open());
    expect(c.editor("trn_1").files).toEqual(["contrat.pdf", "annexe.pdf"]);
    await c.act(() => void c.editor("trn_1").composer.attachment({ index: 0 }).remove());
    await c.act(() => void c.editor("trn_1").composer.addAttachment(picked));
    await c.act(() => c.editor("trn_1").composer.send());
    expect(c.editor("trn_1").files).toEqual(["annexe.pdf", "devis.pdf"]);
    await c.act(() => c.editor("trn_1").composer.send());
    expect(c.requests.map(filesOf)).toEqual([
      ["annexe.pdf", "devis.pdf"],
      ["annexe.pdf", "devis.pdf"],
    ]);
  });

  it("has no file for the agent the message launches, before and after a refusal", async () => {
    const launches = inTurn(
      "trn_1",
      userEntry("1", [
        { type: "agent_launch", name: "@acme/veille", title: "Veille", instructions: "…" },
        { type: "text", content: "fais le point" },
      ]),
      turnEndEntry("3"),
    );
    const c = await open(launches, cut);
    await c.act(() => c.editor("trn_1").open());
    const written = c.editor("trn_1").text;
    expect(written).toContain("fais le point");
    expect(c.editor("trn_1").files).toEqual([]);
    await c.act(() => c.editor("trn_1").composer.send());
    expect(c.editor("trn_1")).toMatchObject({ isEditing: true, text: written, files: [] });
  });
});

describe("someone who may only read the conversation", () => {
  it("changes nothing in it", async () => {
    const reads = { can: () => false, canIn: () => false };
    const c = await openAs(reads, [...first, ...second]);
    expect(c.running()).toBe(false);
    expect(c.page.path.locked).toBe(true);
  });
});

describe("trying a message again", () => {
  it("sends neither message nor answer, and shows it as it was", async () => {
    const c = await open([...first, ...second]);
    await c.act(() => c.page.path.tryAgain("trn_1"));
    const { body } = c.requests[0]!;
    expect(body).toMatchObject({ head_turn_id: "trn_2", replaces_turn_id: "trn_1" });
    expect(body).not.toHaveProperty("message");
    expect(body).not.toHaveProperty("answer");
    expect(c.users().map(({ parts }) => parts)).toEqual([
      [{ type: "text", content: "lis-le" }, FILE_PART],
    ]);
  });

  it("waits for the message that is just ending", async () => {
    const c = await open(second, refuse(409, "chat_turn_in_flight"));
    await c.act(() => c.page.path.tryAgain("trn_2"), 1_100);
    expect(c.requests).toHaveLength(2);
    expect(c.requests[1]).toEqual(c.requests[0]!);
    expect(c.users().every(({ refused }) => !refused)).toBe(true);
  });

  it("refused, is sent again as it was", async () => {
    const c = await open(second, refuse(429, "chat_capacity"));
    await c.act(() => c.page.path.tryAgain("trn_2"));
    await c.act(() => c.page.path.resend(c.users()[0]!.refused!.localId));
    expect(c.requests[1]).toEqual(c.requests[0]!);
    expect(c.users()[0]!.refused).toBeUndefined();
  });
});

describe("replying to an agent", () => {
  const FORMAT = { question: "Format ?", choices: [{ label: "PDF" }, { label: "Word" }] };
  const word = { answers: [{ choices: ["Word"] }] };
  const pdf = { answers: [{ choices: ["PDF"] }] };
  const agentAsks = inTurn(
    "trn_q",
    userEntry("1", "prépare"),
    assistantEntry("2", [toolCallPart("c1", "start_run")]),
    toolEntry("3", [toolResponsePart("c1", askingRunResponse("run_1", [FORMAT]))]),
    turnEndEntry("4"),
  );
  const part = { type: "agent_answer" as const, runId: "run_1", agent: "A", questions: [FORMAT] };
  const replied = inTurn(
    "trn_a",
    userEntry("5", [{ ...part, reply: pdf }]),
    assistantEntry("6", "noté"),
    turnEndEntry("7"),
  );
  const cardOf = (c: Awaited<ReturnType<typeof open>>) =>
    c
      .sources()
      .flatMap((message) => (message.role === "assistant" ? (message.agentQuestions ?? []) : []))
      .at(0);

  it("names the agent's run, and shows the reply on its card at once", async () => {
    const c = await open(agentAsks);
    await c.act(() => c.page.path.answer("run_1", word));
    expect(c.requests[0]!.body).toMatchObject({
      head_turn_id: "trn_q",
      answer: { runId: "run_1", ...word },
    });
    expect(cardOf(c)).toMatchObject({ phase: "sending", outcome: word });
    expect(c.users()).toHaveLength(1);
    expect(c.running()).toBe(true);
  });

  it("takes the reply another tab gave first", async () => {
    const c = await open(agentAsks, () => Response.json({ turn_id: "trn_a", answered: pdf }));
    await c.act(() => c.page.path.answer("run_1", word));
    expect(cardOf(c)?.outcome).toEqual(pdf);
    await c.show([...agentAsks, ...replied]);
    expect(cardOf(c)).toMatchObject({ phase: "answered", outcome: pdf, answeredBy: "trn_a" });
    expect(c.running()).toBe(false);
  });

  it("changed, is another version of the message that holds it", async () => {
    const c = await open([...agentAsks, ...replied]);
    await c.act(() => c.page.path.answer("run_1", word));
    expect(c.requests[0]!.body).toMatchObject({
      replaces_turn_id: "trn_a",
      answer: { runId: "run_1", ...word },
    });
    expect(cardOf(c)).toMatchObject({ phase: "sending", outcome: word });
  });

  it("said again, is sent as it was", async () => {
    const c = await open([...agentAsks, ...replied]);
    await c.act(() => c.page.path.tryAgain("trn_a"));
    expect(c.requests[0]!.body).toMatchObject({ replaces_turn_id: "trn_a" });
    expect(c.requests[0]!.body).not.toHaveProperty("answer");
    expect(cardOf(c)).toMatchObject({ phase: "sending", outcome: pdf });
  });
});

describe("answering a question", () => {
  const word = { answers: [{ choices: ["Word"] }] };

  it("sends the answer for the message that asked, and shows it at once", async () => {
    const c = await open(asks);
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.requests).toMatchObject([
      {
        method: "POST",
        path: CHAT,
        body: { head_turn_id: "trn_q", answer: { runId: "trn_q", ...word } },
      },
    ]);
    expect(c.requests[0]!.body).not.toHaveProperty("message");
    expect(c.requests[0]!.body).not.toHaveProperty("replaces_turn_id");
    expect(c.question()).toMatchObject({ phase: "sending", outcome: word });
    expect(c.users()).toHaveLength(1);
    expect(c.running()).toBe(true);
  });

  it("counts the questions that wait, none once answered", async () => {
    const c = await open(asks);
    expect(c.page.path.asked).toBe(1);
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.page.path.asked).toBe(0);
  });

  it("changed again after a refusal, holds the last refusal alone", async () => {
    const full = refuse(429, "chat_capacity");
    const c = await open([...asks, ...answer], full, full);
    for (const text of ["les deux", "aucun"])
      await c.act(() => c.page.path.answer("trn_q", { answers: [{ text }] }));
    expect(c.requests).toHaveLength(2);
    const refused = c.question()!.refused!;
    expect(refused.answer?.outcome).toEqual({ answers: [{ text: "aucun" }] });
    await c.act(() => c.page.path.dismiss(refused.localId));
    expect(c.question()?.refused).toBeUndefined();
  });

  it("skips it", async () => {
    const c = await open(asks);
    await c.act(() => c.page.path.answer("trn_q", { skipped: true }));
    expect(c.requests[0]!.body.answer).toEqual({ runId: "trn_q", skipped: true });
  });

  it("takes the answer another tab gave first", async () => {
    const answered = { answers: [{ choices: ["PDF"] }] };
    const c = await open(asks, () => Response.json({ turn_id: "trn_a", answered }));
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.question()?.outcome).toEqual(answered);
    await c.show([...asks, ...answer]);
    expect(c.question()).toMatchObject({
      phase: "answered",
      outcome: answered,
      answeredBy: "trn_a",
    });
    expect(c.running()).toBe(false);
  });

  it("changes the answer: another version of the message it opened", async () => {
    const c = await open([...asks, ...answer]);
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.requests[0]!.body).toMatchObject({
      head_turn_id: "trn_a",
      replaces_turn_id: "trn_a",
      answer: { runId: "trn_q", ...word },
    });
    expect(c.question()).toMatchObject({ phase: "sending", outcome: word });
    // What followed the first answer left the thread with it.
    expect(
      c.sources().some((m) => m.role === "assistant" && m.entries.some((e) => e.id === "11")),
    ).toBe(false);
  });

  it("tries the answer again as it was", async () => {
    const c = await open([...asks, ...answer]);
    await c.act(() => c.page.path.tryAgain("trn_a"));
    expect(c.requests[0]!.body).toMatchObject({ replaces_turn_id: "trn_a" });
    expect(c.requests[0]!.body).not.toHaveProperty("answer");
    expect(c.question()).toMatchObject({
      phase: "sending",
      outcome: { answers: [{ choices: ["PDF"] }] },
    });
  });

  it("closes the card when the message that asked was stopped", async () => {
    const c = await open(asks, refuse(409, "chat_question_closed"));
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.question()?.phase).toBe("closed");
  });

  it("refused, no longer holds the page: a run asked, whose entries nothing closes", async () => {
    const server = Promise.withResolvers<Response>();
    const c = await openConversation({
      entries: asks.slice(0, -1),
      row: sessionRow({ id: SESSION }),
      answer: () => server.promise,
    });
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.running()).toBe(true);
    await c.act(() => server.resolve(Promise.resolve().then(refuse(409, "chat_question_closed"))));
    expect(c.sources().at(-1)).toMatchObject({ question: { phase: "closed" } });
    expect(c.running()).toBe(false);
  });

  it("reads the thread again when the question is of another path", async () => {
    const c = await open(asks, refuse(409, "chat_head_moved"));
    await c.act(() => c.page.path.answer("trn_q", word));
    expect(c.reloads).toHaveLength(1);
    expect(c.question()).toMatchObject({ phase: "open" });
    expect(c.question()?.refused).toBeDefined();
  });

  it("is answered by a plain message, sent as any other", async () => {
    const c = await open(asks);
    await c.act(() => c.page.aui.thread().append("en Word"));
    expect(c.requests[0]!.body).not.toHaveProperty("answer");
    expect(c.question()).toMatchObject({ phase: "answered", outcome: { in_message: true } });
  });
});

describe("showing another version", () => {
  const other = inTurn("trn_9", userEntry("20", "x"), turnEndEntry("21"));

  it("asks for it, takes the path the server answers and reads the thread again", async () => {
    const versions = [{ turn_id: "trn_9", turn_ids: ["trn_1", "trn_9"] }];
    const c = await open([...first, ...second], () =>
      Response.json({ head_turn_id: "trn_9", versions }),
    );
    await c.act(() => c.page.path.show("trn_9"));
    expect(c.requests).toEqual([
      { method: "PUT", path: HEAD, body: { turn_id: "trn_9", head_turn_id: "trn_2" } },
    ]);
    expect(c.detail()).toMatchObject({ id: SESSION, head_turn_id: "trn_9", versions });
    expect(c.reloads).toHaveLength(1);
    expect(c.page.path).toMatchObject({ switchingTo: "trn_9", locked: true });

    await c.reread(other);
    expect(c.page.path).toMatchObject({ switchingTo: null, locked: false, failedSwitch: null });
    expect(c.versionsStale()).toBe(false);
  });

  it("reads the thread once when its stream brought that version first", async () => {
    const answered = Promise.withResolvers<Response>();
    const c = await open(first, () => answered.promise);
    await c.act(() => c.page.path.show("trn_9"));
    await c.show(other);
    await c.act(() => answered.resolve(Response.json({ head_turn_id: "trn_9", versions: [] })));
    expect(c.reloads).toHaveLength(0);
    expect(c.page.path).toMatchObject({ switchingTo: null, locked: false });
  });

  it.each([
    ["another tab shows a third one meanwhile", inTurn("trn_10", userEntry("30", "y"))],
    ["the thread could not be read again", undefined],
  ])("unlocks the conversation when %s", async (_, held) => {
    const c = await open(first, () => Response.json({ head_turn_id: "trn_9", versions: [] }));
    await c.act(() => c.page.path.show("trn_9"));
    expect(c.page.path.locked).toBe(true);
    await c.reread(held && [...held, ...inTurn("trn_10", turnEndEntry("31"))]);
    expect(c.page.path).toMatchObject({ switchingTo: null, locked: false });
    // The versions on screen are not those of the answer.
    expect(c.versionsStale()).toBe(true);
  });

  it("says the one it could not show, and leaves the thread as it was", async () => {
    const c = await open(first, refuse(500, "internal_error"));
    await c.act(() => c.page.path.show("trn_9"));
    expect(c.page.path).toMatchObject({ switchingTo: null, failedSwitch: "trn_9" });
    expect(c.reloads).toHaveLength(0);
  });

  it("reads the thread again when another tab moved it", async () => {
    const c = await open(first, refuse(409, "chat_head_moved"));
    await c.act(() => c.page.path.show("trn_9"));
    expect(c.page.path).toMatchObject({ switchingTo: null, failedSwitch: null });
    expect(c.reloads).toHaveLength(1);
  });
});
