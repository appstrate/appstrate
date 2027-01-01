// SPDX-License-Identifier: Apache-2.0

/**
 * Going back in a conversation, by the requests each gesture makes and what the thread shows of
 * them: the runtime is the page's own (`use-conversation-runtime.ts`), over a scripted server.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { act } from "react";
import { ThreadPrimitive, useAuiState } from "@assistant-ui/react";
import { QueryClient } from "@tanstack/react-query";
import type { QuestionReply } from "@appstrate/core/question";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { AttachButton } from "@appstrate/ui/composer/attach-button";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { elementsOf, givenTo, propsOf } from "../../ui/test/plain-document.ts";
import {
  answerIn,
  chatSourceOf,
  type AssistantThreadMessage,
  type UserThreadMessage,
} from "../src/ui/chat-thread.ts";
import type { ChatHost } from "../src/ui/runtime-context.ts";
import { sessionQueryKey } from "../src/ui/sessions.ts";
import { UserMessage } from "../src/ui/thread.tsx";
import { editDraftKey } from "../src/ui/use-message-edit.ts";
import { CHAT, SESSION, conversationHarness } from "./conversation-fixture.tsx";
import {
  answerEntry,
  askingRunResponse,
  assistantEntry,
  inTurn,
  questionAskedEntry,
  questionPart,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";
import { sessionRow } from "./test-host.ts";

const openConversation = conversationHarness();
beforeAll(() => {
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  Object.assign(window, { matchMedia: () => media });
});
const HEAD = `${CHAT}/sessions/${SESSION}/head`;

const FILE_PART = {
  type: "file" as const,
  uri: "appfile://file_1",
  mime_type: "application/pdf",
  name: "contrat.pdf",
};
const PICKED = { uri: "upload://upl_1", name: "devis.pdf", type: "application/pdf", size: 1 };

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
const FORMAT = { question: "Format ?", choices: [{ label: "PDF" }, { label: "Word" }] };
const asks = inTurn(
  "trn_q",
  userEntry("7", "en couleur"),
  assistantEntry("8", [questionPart("c1", FORMAT)]),
  questionAskedEntry("8.5", "8", "c1"),
  turnEndEntry("9"),
);
const refuse = (status: number, code: string) => () => {
  throw Object.assign(new Error(code), { status, code });
};
const cut = () => {
  throw new TypeError("network error");
};
const accepted =
  (entry = "100") =>
  () =>
    Response.json({ turn_id: "trn_new", user_entry_id: entry, uploads: [] }, { status: 202 });

function OwnMessage() {
  const { turnId } = useAuiState((s) => chatSourceOf(s.message)) as UserThreadMessage;
  return (
    <div data-turn={turnId}>
      <UserMessage />
    </div>
  );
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
  queryClient.setQueryData(key, {
    object: "chat_session",
    id: SESSION,
    head_turn_id: "trn_read",
    versions: [],
  });
  const answer = (path: string, init: RequestInit | undefined) => {
    requests.push({
      method: init?.method ?? "GET",
      path,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return (answers.shift() ?? accepted())();
  };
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
      <TranscriptTextContext value={{ t: (key) => key, locale: "fr" }}>
        <ThreadPrimitive.Messages
          components={{ UserMessage: OwnMessage, AssistantMessage: () => null }}
        />
      </TranscriptTextContext>
    ),
  });
  const { sources, drafts } = conversation;
  return {
    ...conversation,
    requests,
    reloads,
    /** The message `turnId`, edited in its place. */
    editor: (turnId: string) => {
      const key = editDraftKey(turnId);
      const drawn = () =>
        elementsOf(
          elementsOf(conversation.at).find((node) => node.attributes.get("data-turn") === turnId)!,
        );
      const form = () => drawn().find(({ tagName }) => tagName === "FORM");
      const { text, files } = drafts.get(key);
      return {
        text,
        files: files.map(({ source }) => source.name),
        isEditing: form() !== undefined,
        open: () =>
          propsOf(
            drawn().find((node) =>
              ["version.edit", "question.change"].includes(node.attributes.get("aria-label")!),
            )!,
          ).onClick(),
        write: (words: string) => drafts.write(key, words, null),
        attach: () => drafts.put(key, { text: "", files: [PICKED] }),
        remove: (index: number) => drafts.remove(key, files[index]!.id),
        send: () => propsOf(form()!).onSubmit({ preventDefault() {} }),
        cancel: () =>
          propsOf(drawn().find((node) => node.textContent === "common:btn.cancel")!).onClick(),
      };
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

/** Edits the message `turnId` to `text`. */
const edit = async (c: Open, turnId: string, text: string) => {
  await c.act(() => c.editor(turnId).open());
  await c.act(() => c.editor(turnId).write(text));
  await c.act(() => c.editor(turnId).send());
};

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
    await edit(c, "trn_1", "relis-le");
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
    await c.act(() => c.editor("trn_1").open());
    // Where it goes is said there too.
    const [button] = givenTo(c.at, AttachButton);
    expect(button!.composer.places).toMatchObject([{ description: "composer.attachHint" }]);
    await c.act(() => c.editor("trn_1").remove(0));
    await c.act(() => c.editor("trn_1").attach());
    await c.act(() => c.editor("trn_1").send());
    expect(partsOf(c.requests[0]!)).toMatchObject([
      { type: "text", text: "lis-le" },
      { type: "file", url: "upload://upl_1", filename: "devis.pdf" },
    ]);
  });

  it.each([
    ["the head moved in another tab", refuse(409, "chat_head_moved"), 1],
    ["the network was cut", cut, 0],
    ["the chat is full", refuse(429, "chat_capacity"), 0],
  ])("keeps the thread and what was typed when %s", async (_, refusal, reloads) => {
    const c = await open([...first, ...second], refusal);
    await edit(c, "trn_1", "relis-le");
    expect(c.users().map(({ turnId }) => turnId)).toEqual(["trn_1", "trn_2"]);
    const { refused } = c.users()[0]!;
    expect(refused?.parts[0]).toEqual({ type: "text", content: "relis-le" });
    expect(refused?.refusal).toBeDefined();
    expect(c.running()).toBe(false);
    expect(c.reloads).toHaveLength(reloads);

    await c.act(() => c.page.path.dismiss(refused!.localId));
    expect(c.users()[0]!.refused).toBeUndefined();
  });

  it.each(["before", "after"])(
    "leaves its text to the composer alone, refused %s its message left the thread",
    async (when) => {
      const server = Promise.withResolvers<void>();
      const refused = () => server.promise.then(refuse(409, "chat_head_moved"));
      const c = await open([...first, ...second], refused);
      await edit(c, "trn_2", "et donc ?");
      const steps = [() => c.act(() => server.resolve()), () => c.show(first)];
      for (const step of when === "before" ? steps : steps.reverse()) await step();
      expect([c.sources().length, c.written()]).toEqual([2, ["et donc ?"]]);
      expect(c.page.path.draftKept).toBe(true);
      await c.show([...first, ...second]);
      expect(c.users()[1]!.refused).toBeUndefined();
    },
  );

  it("hands the draft of a message that left the thread to the composer, beside what it holds", async () => {
    const c = await open([...first, ...second]);
    await c.act(() => c.drafts.write(SESSION, "déjà là", null));
    await c.act(() => c.editor("trn_2").open());
    await c.act(() => c.editor("trn_2").write("et donc ?"));
    await c.act(() => c.editor("trn_2").attach());
    await c.show(first);
    expect(c.written()).toEqual(["déjà là\n\net donc ?", "devis.pdf"]);
    expect(c.page.path.draftKept).toBe(true);

    await c.act(() => c.page.aui.thread().append("autre"));
    expect(c.page.path.draftKept).toBe(false);
  });

  it.each([
    ["a message", "refused", "trn_2", "et donc ?"],
    ["a message", "accepted", "trn_2", "et donc ?"],
    ["an answer", "refused", "trn_a", ""],
    ["an answer", "accepted", "trn_a", ""],
  ])(
    "ends when %s leaves the thread, one above it tried again and %s: back, it is as any other",
    async (_, way, turnId, written) => {
      const answer = answerEntry("10", "c1", { answers: [{ choices: ["PDF"] }] });
      const answered = inTurn("trn_a", answer, assistantEntry("11", "voilà"), turnEndEntry("12"));
      const path = [...first, ...second, ...asks, ...answered];
      const server = Promise.withResolvers<void>();
      const says = way === "refused" ? refuse(429, "chat_capacity") : accepted();
      const c = await open(path, () => server.promise.then(says));
      await c.act(() => c.editor(turnId).open());
      if (written) await c.act(() => c.editor(turnId).write(written));
      await c.act(() => c.page.path.tryAgain("trn_1"));
      expect(c.users()).toHaveLength(1);
      await c.act(() => server.resolve());
      if (way === "accepted") {
        await c.show(inTurn("trn_new", userEntry("100", "lis-le"), turnEndEntry("101")));
        await c.show(path);
      }
      expect(c.users()).toHaveLength(4);
      expect([c.editor(turnId).isEditing, c.written()]).toEqual([false, [written]]);
    },
  );
});

describe("the draft of a message that left the thread", () => {
  it.each([
    ["another file", ["devis.pdf"]],
    ["fewer files", ["contrat.pdf", "devis.pdf"]],
  ])("is kept whole when what took its place holds %s", async (_, names) => {
    const c = await open(first);
    const files = names.map((name) => ({ ...PICKED, name }));
    await c.act(() => c.drafts.put("edit:gone", { text: "lis-le", files }));
    await c.act(() => c.page.path.keepDraft({ from: "edit:gone" }));
    expect(c.written()).toEqual(["lis-le", ...names]);
  });

  it("is dropped when this very text and file took its place, as the server named it", async () => {
    const c = await open(first);
    const same = { ...PICKED, name: "contrat..pdf" };
    await c.act(() => c.drafts.put("edit:gone", { text: "lis-le", files: [same] }));
    await c.act(() => c.page.path.keepDraft({ from: "edit:gone" }));
    expect(c.written()).toEqual([""]);
    expect(c.drafts.get("edit:gone").text).toBe("");
    expect(c.page.path.draftKept).toBe(false);
  });
});

describe("the form of an edited message", () => {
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
      await c.act(() => c.editor("trn_1").write(`relis-le ${refusals}`));
      await c.act(() => c.editor("trn_1").send());
      expect(c.editor("trn_1")).toMatchObject({
        isEditing: true,
        text: `relis-le ${refusals}`,
        files: ["contrat.pdf"],
      });
    }
    await c.act(() => c.editor("trn_1").send());
    expect(c.requests.map(filesOf)).toEqual([["contrat.pdf"], ["contrat.pdf"], ["contrat.pdf"]]);
  });

  it("holds after a refusal neither the file taken out nor another order", async () => {
    const c = await open(twoFiles, cut);
    await c.act(() => c.editor("trn_1").open());
    expect(c.editor("trn_1").files).toEqual(["contrat.pdf", "annexe.pdf"]);
    await c.act(() => c.editor("trn_1").remove(0));
    await c.act(() => c.editor("trn_1").attach());
    await c.act(() => c.editor("trn_1").send());
    expect(c.editor("trn_1").files).toEqual(["annexe.pdf", "devis.pdf"]);
    await c.act(() => c.editor("trn_1").send());
    expect(c.requests.map(filesOf)).toEqual([
      ["annexe.pdf", "devis.pdf"],
      ["annexe.pdf", "devis.pdf"],
    ]);
  });

  it("opens on what was written when its conversation was left, until « Annuler »", async () => {
    const c = await open(first);
    await c.act(() => c.editor("trn_1").open());
    await c.act(() => c.editor("trn_1").write("relis-le"));
    await c.act(() => c.editor("trn_1").attach());
    await c.leave();

    const back = await openAs({ drafts: c.drafts }, first);
    expect(back.editor("trn_1").isEditing).toBe(false);
    await back.act(() => back.editor("trn_1").open());
    expect(back.editor("trn_1")).toMatchObject({
      text: "relis-le",
      files: ["contrat.pdf", "devis.pdf"],
    });
    await back.act(() => back.editor("trn_1").cancel());
    await back.act(() => back.editor("trn_1").open());
    expect(back.editor("trn_1")).toMatchObject({ text: "lis-le", files: ["contrat.pdf"] });
  });

  it("is left by Escape, not by the one that closes a composition", async () => {
    const c = await open(first);
    await c.act(() => c.editor("trn_1").open());
    const escape = (nativeEvent: object) =>
      c.act(() =>
        propsOf(
          elementsOf(c.at).find((node) => node.attributes.get("data-testid") === "message-edit")!,
        ).onKeyDown({ key: "Escape", preventDefault() {}, nativeEvent }),
      );
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      await escape(composing);
      expect(c.editor("trn_1").isEditing).toBe(true);
    }
    await escape({});
    expect(c.editor("trn_1").isEditing).toBe(false);
  });

  it("opens on a version refused once its conversation was left", async () => {
    const answer = Promise.withResolvers<Response>();
    const c = await open(first, () => answer.promise);
    await edit(c, "trn_1", "relis-le");
    await c.leave();
    await c.act(() => answer.reject(new TypeError("network error")));
    const back = await openAs({ drafts: c.drafts }, first);
    await back.act(() => back.editor("trn_1").open());
    expect(back.editor("trn_1").text).toBe("relis-le");
  });

  it("left with its conversation, stays out of the composer when its message leaves the thread", async () => {
    const c = await open([...first, ...second]);
    await c.act(() => c.editor("trn_2").open());
    await c.act(() => c.editor("trn_2").write("et donc ?"));
    await c.leave();
    const back = await openAs({ drafts: c.drafts }, [...first, ...second]);
    await back.show(first);
    expect(back.written()).toEqual([""]);
    expect(c.drafts.get(editDraftKey("trn_2")).text).toBe("et donc ?");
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
    await c.act(() => c.editor("trn_1").send());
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

/** Answers, by an agent's message or the assistant's: what the page sends and shows of both is the same. */
describe.each([
  {
    of: "an agent",
    runId: "run_1",
    asking: inTurn(
      "trn_q",
      userEntry("1", "en couleur"),
      assistantEntry("2", [toolCallPart("c1", "start_run")]),
      toolEntry("3", [toolResponsePart("c1", askingRunResponse("run_1", [FORMAT]))]),
      turnEndEntry("4"),
    ),
    stored: (reply: QuestionReply) =>
      userEntry("10", [
        { type: "agent_answer", runId: "run_1", agent: "A", questions: [FORMAT], reply },
      ]),
  },
  {
    of: "the assistant",
    runId: "trn_q",
    asking: asks,
    stored: (reply: QuestionReply) => answerEntry("10", "c1", reply),
  },
])("answering $of", ({ runId, asking, stored }) => {
  // In the very words of the message before the question.
  const word = { answers: [{ choices: ["Word"], text: "en couleur" }] };
  const pdf = { answers: [{ choices: ["PDF"] }] };
  const given = (reply: QuestionReply) => ({
    type: "agent_answer" as const,
    runId,
    agent: "A",
    questions: [FORMAT],
    reply,
  });
  const replied = inTurn("trn_a", stored(pdf), assistantEntry("11", "noté"), turnEndEntry("12"));
  /** What the last message of the person answers, and what became of the question. */
  const shown = (c: Open) => {
    const { parts } = c.users().at(-1)!;
    const questions = c
      .sources()
      .flatMap((m) => (m.role === "assistant" ? [m.question, ...(m.agentQuestions ?? [])] : []));
    return { reply: answerIn(parts)?.reply, phase: questions.find((asked) => asked)?.phase };
  };

  it("names the run that asked, and is a message of the person at once", async () => {
    const c = await open(asking);
    await c.act(() => c.page.path.answer(given(word)));
    expect(c.requests).toMatchObject([
      { method: "POST", path: CHAT, body: { head_turn_id: "trn_q", answer: { runId, ...word } } },
    ]);
    for (const absent of ["message", "replaces_turn_id"])
      expect(c.requests[0]!.body).not.toHaveProperty(absent);
    expect(shown(c)).toEqual({ reply: word, phase: "answered" });
    expect(c.users()).toHaveLength(2);
    expect(c.running()).toBe(true);
  });

  it("skips", async () => {
    const c = await open(asking);
    await c.act(() => c.page.path.answer(given({ skipped: true })));
    expect(c.requests[0]!.body.answer).toEqual({ runId, skipped: true });
    expect(shown(c).reply).toEqual({ skipped: true });
  });

  it("leaves its place to the answer another tab gave first, its own words to the composer", async () => {
    const c = await open(asking, () => Response.json({ turn_id: "trn_a", answered: pdf }));
    await c.act(() => c.page.path.answer(given(word)));
    expect(c.written()[0]).toBe("en couleur");
    await c.reread([...asking, ...replied]);
    expect(shown(c)).toEqual({ reply: pdf, phase: "answered" });
    expect(c.users()).toHaveLength(2);
    expect(c.running()).toBe(false);
  });

  it("sent twice, keeps its words where they are", async () => {
    const c = await open(asking, () => Response.json({ turn_id: "trn_a", answered: word }));
    await c.act(() => c.page.path.answer(given(word)));
    expect(c.page.path.draftKept).toBe(false);
  });

  it("changed, is another version of the message that holds it", async () => {
    const c = await open([...asking, ...replied]);
    await c.act(() => c.page.path.answer(given(word), "trn_a"));
    expect(c.requests[0]!.body).toMatchObject({
      head_turn_id: "trn_a",
      replaces_turn_id: "trn_a",
      answer: { runId, ...word },
    });
    // What followed the first answer left the thread with it.
    expect(c.users()).toHaveLength(2);
    expect(c.sources().at(-1)).toMatchObject({ role: "assistant", entries: [] });
    expect(shown(c)).toEqual({ reply: word, phase: "answered" });
  });

  it("said again, is sent as it was", async () => {
    const c = await open([...asking, ...replied]);
    await c.act(() => c.page.path.tryAgain("trn_a"));
    expect(c.requests[0]!.body).toMatchObject({ replaces_turn_id: "trn_a" });
    expect(c.requests[0]!.body).not.toHaveProperty("answer");
    expect(shown(c)).toEqual({ reply: pdf, phase: "answered" });
  });

  it("changed again after a refusal, holds the last refusal alone", async () => {
    const full = refuse(429, "chat_capacity");
    const c = await open([...asking, ...replied], full, full);
    for (const text of ["les deux", "aucun"])
      await c.act(() => c.page.path.answer(given({ answers: [{ text }] }), "trn_a"));
    expect(c.requests).toHaveLength(2);
    const { refused } = c.users().at(-1)!;
    expect(answerIn(refused!.parts)?.reply).toEqual({ answers: [{ text: "aucun" }] });
    expect(shown(c).reply).toEqual(pdf);
    await c.act(() => c.page.path.dismiss(refused!.localId));
    expect(c.users().at(-1)!.refused).toBeUndefined();
  });

  it("refused for good, leaves the question closed and its words to the composer", async () => {
    const c = await open(asking, refuse(409, "chat_question_closed"));
    await c.act(() => c.page.path.answer(given(word)));
    expect(shown(c)).toEqual({ reply: undefined, phase: "closed" });
    expect(c.written()[0]).toBe("en couleur");
  });

  it.each([
    ["refused for good", refuse(409, "chat_question_closed")],
    ["refused for now", refuse(429, "chat_capacity")],
    ["never answered", cut],
    ["given in another tab", () => Response.json({ turn_id: "trn_a", answered: pdf })],
  ])("%s once its reader left, keeps its words, unless the organization ended", async (_, says) => {
    for (const ended of [false, true]) {
      const server = Promise.withResolvers<void>();
      const c = await open(asking, () => server.promise.then(says));
      await c.act(() => c.page.path.answer(given(word)));
      await c.leave();
      if (ended) await c.act(() => c.drafts.clear());
      await c.act(() => server.resolve());
      expect(c.written()).toEqual([ended ? "" : "en couleur"]);
    }
  });

  it.each([undefined, "trn_a"])(
    "stored though the page lost track of it, does not come back to who left: in place of %p",
    async (changed) => {
      const path = [...asking, ...inTurn("trn_b", { ...stored(word), id: "20" })];
      const c = await openConversation({
        entries: changed ? [...asking, ...replied] : asking,
        answer: (url) => {
          if (url === CHAT) return cut();
          const after = new URLSearchParams(url.split("?")[1]).get("after");
          const at = path.findIndex(({ id }) => id === after);
          // What the server cut off its path is no place to read from.
          if (after && at === -1) return refuse(409, "chat_head_moved")();
          return Response.json({ object: "list", data: path.slice(at + 1), hasMore: false });
        },
      });
      await c.act(() => c.page.path.answer(given(word), changed));
      await c.leave();
      expect(c.written()).toEqual([""]);
    },
  );

  it.each([
    ["the chat is full", refuse(429, "chat_capacity")],
    ["the quota is spent", refuse(402, "quota_exceeded")],
    ["the network was cut", cut],
  ])("refused for now, stays on its card alone until its reader leaves: %s", async (_, says) => {
    for (const changed of [undefined, "trn_a"]) {
      const c = await open(changed ? [...asking, ...replied] : asking, says, says);
      for (let refusals = 1; refusals <= 2; refusals++) {
        await c.act(() => c.page.path.answer(given(word), changed));
        expect(c.written()).toEqual([""]);
      }
      expect(shown(c).phase).toBe(changed ? "answered" : "open");
      await c.leave();
      expect(c.written()).toEqual(["en couleur"]);
    }
  });

  it.each([
    ["its question gone", undefined, first],
    ["its question answered in another tab", undefined, [...asking, ...replied]],
    ["the answer it changes gone", "trn_a", asking],
  ])("refused with %s, leaves its words to the composer, once", async (_, changed, path) => {
    const server = Promise.withResolvers<void>();
    const refused = () => server.promise.then(refuse(429, "chat_capacity"));
    const c = await open(changed ? [...asking, ...replied] : asking, refused);
    await c.act(() => c.page.path.answer(given(word), changed));
    await c.show(path);
    await c.act(() => server.resolve());
    expect(c.written()).toEqual(["en couleur"]);
    await c.leave();
    expect(c.written()).toEqual(["en couleur"]);
  });

  it("stored though the page lost track of it, is as any once the transcript holds it", async () => {
    const c = await open(asking, cut);
    await c.act(() => c.page.path.answer(given(word)));
    const path = [...asking, ...inTurn("trn_b", stored(word))];
    await c.show(path);
    expect([c.users().length, c.running(), c.written()]).toEqual([2, true, [""]]);
    await c.leave();
    expect(c.written()).toEqual([""]);

    const lost = await open(asking, cut);
    await lost.act(() => lost.page.path.answer(given(word)));
    await lost.leave();
    expect(lost.written()).toEqual(["en couleur"]);
    expect((await openAs({ drafts: lost.drafts }, path)).written()).toEqual([""]);
  });

  it("refused for now, is over once given again", async () => {
    const c = await open(asking, refuse(429, "chat_capacity"));
    for (const reply of [word, pdf]) await c.act(() => c.page.path.answer(given(reply)));
    await c.leave();
    expect(c.written()).toEqual([""]);
  });
});

describe("answering a question", () => {
  const word = {
    type: "agent_answer" as const,
    runId: "trn_q",
    agent: "",
    questions: [FORMAT],
    reply: { answers: [{ choices: ["Word"] }] },
  };

  it("counts the questions that wait, none once answered", async () => {
    const c = await open(asks);
    expect(c.page.path.asked).toBe(1);
    await c.act(() => c.page.path.answer(word));
    expect(c.page.path.asked).toBe(0);
  });

  it("refused, no longer holds the page: a run asked, whose entries nothing closes", async () => {
    const server = Promise.withResolvers<Response>();
    const c = await openConversation({
      entries: asks.slice(0, -1),
      row: sessionRow({ id: SESSION }),
      answer: () => server.promise,
    });
    await c.act(() => c.page.path.answer(word));
    expect(c.running()).toBe(true);
    await c.act(() => server.resolve(Promise.resolve().then(refuse(409, "chat_question_closed"))));
    expect(c.sources().at(-1)).toMatchObject({ question: { phase: "closed" } });
    expect(c.running()).toBe(false);
  });

  it("reads the thread again when the question is of another path", async () => {
    const c = await open(asks, refuse(409, "chat_head_moved"));
    await c.act(() => c.page.path.answer(word));
    expect(c.reloads).toHaveLength(1);
    expect(c.question()).toMatchObject({ phase: "open" });
    expect(c.question()?.refused).toBeDefined();
  });

  it("is answered by a plain message, sent as any other", async () => {
    const c = await open(asks);
    await c.act(() => c.page.aui.thread().append("en Word"));
    expect(c.requests[0]!.body).not.toHaveProperty("answer");
    expect(c.question()).toMatchObject({ phase: "answered" });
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
