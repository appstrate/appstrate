// SPDX-License-Identifier: Apache-2.0

/**
 * An answer to a question, clicked for real: given on its card, changed in its message's place, and
 * where the person's own words go when either form is taken away. The keyboard and the focus are in
 * `e2e/tests/chat/`.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { ThreadPrimitive } from "@assistant-ui/react";
import { QueryClient } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { elementsOf, propsOf, type Drawn } from "../../ui/test/plain-document.ts";
import { ChatReply } from "../src/ui/chat-reply.tsx";
import { UserMessage } from "../src/ui/thread.tsx";
import { CHAT, conversationHarness } from "./conversation-fixture.tsx";
import {
  answerEntry,
  askingRunResponse,
  assistantEntry,
  inTurn,
  questionAskedEntry,
  questionPart,
  stepEntry,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const openConversation = conversationHarness();
// A phone: a form that is sent asks for no other focus.
const phone = { matches: false, addEventListener() {}, removeEventListener() {} };
beforeAll(() => Object.assign(window, { matchMedia: () => phone }));

const THREAD = { UserMessage, AssistantMessage: ChatReply };

const NAMES = [{ question: "Quel nom ?" }, { question: "Quel mois ?" }];
const asking = inTurn(
  "trn_q",
  userEntry("1", "prépare"),
  assistantEntry("2", [toolCallPart("c1", "start_run")]),
  toolEntry("3", [toolResponsePart("c1", askingRunResponse("run_1", NAMES))]),
  turnEndEntry("4"),
);
const reply = { answers: [{ text: "Bilan" }, {}] };
const replied = inTurn(
  "trn_a",
  userEntry("5", [{ type: "agent_answer", runId: "run_1", agent: "A", questions: NAMES, reply }]),
  assistantEntry("6", "noté"),
  turnEndEntry("7"),
);
/** The same, asked by the assistant itself: its answer alone can change. */
const own = inTurn(
  "trn_q",
  userEntry("1", "prépare"),
  assistantEntry("2", [questionPart("c1", ...NAMES)]),
  questionAskedEntry("3", "2", "c1"),
  turnEndEntry("4"),
);
const ownAnswered = inTurn(
  "trn_a",
  answerEntry("5", "c1", reply),
  stepEntry("5.5", "reprompt", { reason: "question_answered" }),
  assistantEntry("6", "noté"),
  turnEndEntry("7"),
);
const full = () => {
  throw Object.assign(new Error("full"), { status: 429, code: "chat_capacity" });
};
const accepted = () =>
  Response.json({ turn_id: "trn_b", user_entry_id: "100", uploads: [] }, { status: 202 });

async function open(entries: PublicTranscriptEntry[], answer: () => Response = accepted) {
  const sent: Record<string, unknown>[] = [];
  let at: HTMLElement | null = null;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const c = await openConversation({
    entries,
    queryClient,
    answer: (path, init) => {
      if (path !== CHAT) return Response.json({ data: [], hasMore: false });
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answer();
    },
    children: () => (
      <TranscriptTextContext value={{ t: (key) => key, locale: "fr" }}>
        <div ref={(node) => void (at = node)}>
          <ThreadPrimitive.Messages components={THREAD} />
        </div>
      </TranscriptTextContext>
    ),
  });
  const all = (match: (node: Drawn) => boolean) => elementsOf(at!).filter(match);
  const fields = (inUse = true) =>
    all((node) => node.tagName === "TEXTAREA" && node.attributes.has("disabled") !== inUse);
  const held = (inUse: boolean) =>
    fields(inUse).map((node) => String((propsOf(node) as { value?: string }).value));
  return {
    ...c,
    sent,
    /** What the fields to write in hold. */
    fields: () => held(true),
    /** What those of a card out of use do. */
    card: () => held(false),
    type: (index: number, value: string) =>
      c.act(() => propsOf(fields()[index]!).onChange({ target: { value } })),
    press: (name: string) =>
      c.act(() =>
        propsOf(
          all(
            (node) =>
              node.tagName === "BUTTON" &&
              (node.textContent === name || node.attributes.get("aria-label") === name),
          ).at(-1)!,
        ).onClick({ preventDefault() {} }),
      ),
    submit: () =>
      c.act(() =>
        (
          propsOf(all((node) => node.tagName === "FORM").at(-1)!) as unknown as {
            onSubmit: (event: object) => void;
          }
        ).onSubmit({ preventDefault() {} }),
      ),
    offered: (label: string) =>
      all((node) => node.tagName === "BUTTON" && node.attributes.get("aria-label") === label)
        .length,
    alerts: () => all((node) => node.attributes.get("role") === "alert").length,
    kept: () => c.page.runtime.thread.composer.getState().text,
  };
}

describe("an answer given on its card", () => {
  it("is sent, and its card stays filled with it, out of use", async () => {
    const c = await open(asking);
    await c.type(0, "Bilan");
    await c.submit();
    expect(c.sent).toMatchObject([{ answer: { runId: "run_1", ...reply } }]);
    expect(c.fields()).toEqual([]);
    expect(c.card()).toEqual(["Bilan", ""]);
    expect(c.kept()).toBe("");
  });

  it("refused, finds again what was typed, with why", async () => {
    const c = await open(asking, full);
    await c.type(0, "Bilan");
    await c.submit();
    expect(c.fields()).toEqual(["Bilan", ""]);
    expect(c.alerts()).toBe(1);
  });

  it("given in another tab meanwhile, leaves to the composer what was typed", async () => {
    const c = await open(asking);
    await c.type(1, "Mai");
    await c.receive(...replied);
    expect(c.fields()).toEqual([]);
    expect(c.card()).toEqual(["Bilan", ""]);
    expect(c.kept()).toBe("Mai");
  });
});

describe("an answer changed in its place", () => {
  it("opens on what was answered, and is sent as another version", async () => {
    const c = await open([...own, ...ownAnswered]);
    await c.press("question.change");
    expect(c.fields()).toEqual(["Bilan", ""]);
    await c.type(1, "Mai");
    await c.submit();
    const changed = { answers: [{ text: "Bilan" }, { text: "Mai" }] };
    expect(c.sent).toMatchObject([
      { replaces_turn_id: "trn_a", answer: { runId: "trn_q", ...changed } },
    ]);
    expect(c.fields()).toEqual([]);
    expect(c.card()).toEqual(["Bilan", "Mai"]);
  });

  it("refused, opens again on what was sent; cancelled, is the answer it was", async () => {
    const c = await open([...own, ...ownAnswered], full);
    await c.press("question.change");
    await c.type(0, "Budget");
    await c.submit();
    expect(c.fields()).toEqual(["Budget", ""]);
    expect(c.alerts()).toBe(1);
    await c.press("common:btn.cancel");
    expect(c.fields()).toEqual([]);
    expect(c.alerts()).toBe(0);
    await c.press("question.change");
    expect(c.fields()).toEqual(["Bilan", ""]);
    expect(c.kept()).toBe("");
  });

  it.each([
    ["Mai", "Bilan\n\nMai"],
    ["", ""],
  ])("gone with its message, typed %p in, leaves %p to the composer", async (typed, kept) => {
    const c = await open([...own, ...ownAnswered]);
    await c.press("question.change");
    if (typed) await c.type(1, typed);
    await c.show(own);
    expect(c.kept()).toBe(kept);
  });
});

describe("the messages of a conversation that replies to runs", () => {
  // No `turn_end` closes a run that is no message.
  const runs = [
    ...inTurn(
      "run_1",
      userEntry("1", "prépare"),
      assistantEntry("2", [questionPart("c1", ...NAMES)]),
      questionAskedEntry("2.5", "2", "c1"),
    ),
    ...inTurn("run_2", answerEntry("3", "c1", reply), assistantEntry("4", "voilà")),
  ];
  const said = inTurn(
    "trn_1",
    userEntry("5", "et ?"),
    assistantEntry("6", "oui"),
    turnEndEntry("7"),
  );

  it("can be changed and tried again, not what was asked of the runs", async () => {
    const c = await open(runs);
    const offered = () =>
      ["version.edit", "question.change", "version.tryAgain"].map((label) => c.offered(label));
    expect(offered()).toEqual([0, 0, 0]);
    await c.receive(...said);
    expect(offered()).toEqual([1, 0, 1]);
    await c.press("version.tryAgain");
    expect(c.sent).toMatchObject([{ replaces_turn_id: "trn_1" }]);
  });
});
