// SPDX-License-Identifier: Apache-2.0

/**
 * The form an agent's questions are answered with, mounted for real: what it replies, and what it
 * holds back. The keyboard and the focus are in `e2e/tests/chat/question-card.ui.spec.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act, useState, type ComponentProps, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type {
  AskedQuestion,
  QuestionAnswer,
  QuestionOutcome,
  QuestionReply,
} from "@appstrate/core/question";
import { GivenAnswer } from "../src/transcript/answer-lines.tsx";
import { draftsOf } from "../src/transcript/question-drafts.ts";
import { QuestionForm } from "../src/transcript/question-form.tsx";
import { elementsOf, installPlainDocument, propsOf, type Drawn } from "./plain-document.ts";

const container = installPlainDocument();

const FORMAT: AskedQuestion = {
  question: "Which format?",
  choices: [{ label: "PDF", help: "To print" }, { label: "Word" }],
};
const MONTHS: AskedQuestion = {
  question: "Which months?",
  choices: [{ label: "May" }, { label: "June" }],
  multiple: true,
};
const NAME: AskedQuestion = { question: "Which name?" };

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((leave) => leave()));

type FormProps = Partial<ComponentProps<typeof QuestionForm>>;

function open(questions: readonly AskedQuestion[], props: FormProps = {}) {
  const at = container();
  const root = createRoot(at);
  mounted.push(() => act(() => root.unmount()));
  const replies: QuestionReply[] = [];
  function Host(over: FormProps) {
    const [drafts, setDrafts] = useState<readonly QuestionAnswer[]>([]);
    return (
      <QuestionForm
        questions={questions}
        drafts={drafts}
        onDrafts={setDrafts}
        onReply={(reply) => replies.push(reply)}
        {...over}
      />
    );
  }
  const show = (over: FormProps) => act(() => root.render(<Host {...over} />));
  show(props);
  const all = (match: (node: Drawn) => boolean) => elementsOf(at).filter(match);
  const run = (node: Drawn, handler: string, event: object = {}) =>
    act(() =>
      (propsOf(node) as Record<string, (event: object) => void>)[handler]!({
        preventDefault() {},
        ...event,
      }),
    );
  const button = (name: string) =>
    all((node) => node.tagName === "BUTTON" && node.textContent === name)[0]!;
  return {
    replies,
    show,
    button,
    text: () => at.textContent ?? "",
    fields: () => all((node) => node.tagName === "TEXTAREA"),
    /** Whether each checkbox is taken. */
    checked: () =>
      all((node) => node.attributes.get("role") === "checkbox").map((node) =>
        node.attributes.get("aria-checked"),
      ),
    /** Its checkboxes, then its radios. */
    controls: () =>
      all((node) => ["checkbox", "radio"].includes(node.attributes.get("role") ?? "")),
    /** The words of its choices. */
    titles: () =>
      all((node) => node.tagName === "DIV" && node.attributes.get("data-slot") === "field-label"),
    alerts: () => all((node) => node.attributes.get("role") === "alert"),
    /** Presses the choice `label`; `detail` is 0 from the keyboard. */
    choose: (label: string, detail = 1) =>
      run(
        all((node) => node.tagName === "LABEL" && !!node.textContent?.startsWith(label))[0]!,
        "onClick",
        { detail },
      ),
    type: (index: number, value: string) =>
      run(all((node) => node.tagName === "TEXTAREA")[index]!, "onChange", { target: { value } }),
    press: (name: string) => run(button(name), "onClick"),
    submit: () => run(all((node) => node.tagName === "FORM")[0]!, "onSubmit"),
  };
}

const isDisabled = (node: Drawn) => node.attributes.has("disabled");

describe("QuestionForm", () => {
  it("answers one question with the choice clicked", () => {
    const form = open([FORMAT]);
    form.choose("Word");
    expect(form.replies).toEqual([{ answers: [{ choices: ["Word"] }] }]);
  });

  it("does not answer from the keyboard, nor over the person's own words", () => {
    const form = open([FORMAT]);
    form.choose("Word", 0);
    form.type(0, "both");
    form.choose("Word");
    expect(form.replies).toEqual([]);
  });

  it("answers nothing on a click when several questions or choices are open", () => {
    const several = open([FORMAT, NAME]);
    several.choose("Word");
    const multiple = open([MONTHS]);
    multiple.choose("May");
    expect([...several.replies, ...multiple.replies]).toEqual([]);
  });

  it("gives one answer per question, trimmed, an empty one for what was left out", () => {
    const form = open([FORMAT, MONTHS, NAME]);
    expect(isDisabled(form.button("question.submit"))).toBe(true);
    form.type(2, "   ");
    expect(isDisabled(form.button("question.submit"))).toBe(true);
    form.type(2, "  invoices.pdf ");
    form.submit();
    expect(form.replies).toEqual([{ answers: [{}, {}, { text: "invoices.pdf" }] }]);
  });

  it("limits the person's own words to what a reply may hold", () => {
    expect(propsOf(open([NAME]).fields()[0]!)).toMatchObject({ maxLength: 4_000 });
  });

  it("skips, or cancels in its place", () => {
    const form = open([FORMAT]);
    form.press("question.skip");
    expect(form.replies).toEqual([{ skipped: true }]);
    let cancelled = 0;
    const changing = open([FORMAT], { onCancel: () => (cancelled += 1), disabled: true });
    expect(changing.text()).not.toContain("question.skip");
    expect(isDisabled(changing.button("common:btn.cancel"))).toBe(false);
    changing.press("common:btn.cancel");
    expect([cancelled, changing.replies]).toEqual([1, []]);
  });

  it("replies nothing while disabled", () => {
    const form = open([FORMAT], { disabled: true });
    form.choose("Word");
    form.submit();
    expect(form.replies).toEqual([]);
    for (const name of ["question.submit", "question.skip"])
      expect(isDisabled(form.button(name))).toBe(true);
  });

  it("settled, holds what was answered in the fields it was asked with", () => {
    const outcome = { answers: [{ choices: ["May"], text: "and July" }, { text: "x.pdf" }] };
    const form = open([MONTHS, NAME], { disabled: true, drafts: draftsOf(outcome) });
    const held = (node: Drawn) => (propsOf(node) as { value?: string }).value;
    expect(form.fields().map(held)).toEqual(["and July", "x.pdf"]);
    expect(form.checked()).toEqual(["true", "false"]);
    expect(form.fields().every(isDisabled)).toBe(true);
    expect([draftsOf({ skipped: true }), draftsOf(null)]).toEqual([[], []]);
  });

  it("settled, dims what was left out alone", () => {
    const outcome = { answers: [{ choices: ["May"] }, { choices: ["Word"] }, { text: "x.pdf" }] };
    const form = open([MONTHS, FORMAT, NAME], { disabled: true, drafts: draftsOf(outcome) });
    const reads = (nodes: Drawn[]) =>
      nodes.map((node) => !!node.attributes.get("class")?.includes("opacity-100"));
    expect(reads(form.controls())).toEqual([true, false, false, true]);
    expect(reads(form.titles())).toEqual([true, false, false, true]);
    expect(reads(form.fields())).toEqual([false, false, true]);
  });

  it("draws what its owner adds after its own buttons, and never sends for it", () => {
    let abandoned = 0;
    const actions = (
      <button type="button" onClick={() => (abandoned += 1)}>
        abandon
      </button>
    );
    const form = open([FORMAT], { actions });
    expect(form.text()).toMatch(/question\.submit.*question\.skip.*abandon/);
    form.press("abandon");
    expect([abandoned, form.replies]).toEqual([1, []]);
  });

  it("sends once: pending, it says so and keeps its buttons in reach of the focus", () => {
    const form = open([FORMAT, NAME]);
    form.type(1, "invoices.pdf");
    form.show({ pending: true });
    expect(form.text()).toContain("question.sending");
    form.submit();
    form.press("question.skip");
    expect(form.replies).toEqual([]);
    for (const name of ["question.submit", "question.skip"]) {
      expect(isDisabled(form.button(name))).toBe(false);
      expect(form.button(name).attributes.get("aria-disabled")).toBe("true");
    }
    expect(form.fields().every(isDisabled)).toBe(true);
  });

  it("refused, says why and keeps what was written", () => {
    const form = open([NAME], { note: "a note" });
    expect(form.text()).toContain("a note");
    expect(form.alerts()).toEqual([]);
    form.type(0, "invoices.pdf");
    form.show({ error: "Too many runs" });
    expect(form.alerts().map((node) => node.textContent)).toEqual(["Too many runs"]);
    form.submit();
    expect(form.replies).toEqual([{ answers: [{ text: "invoices.pdf" }] }]);
  });
});

function draw(node: ReactNode) {
  const at = container();
  const root = createRoot(at);
  mounted.push(() => act(() => root.unmount()));
  act(() => root.render(node));
  return at;
}

describe("GivenAnswer", () => {
  it("reads each question with its answer, or with the choices nobody took", () => {
    const read = (outcome: QuestionOutcome) =>
      elementsOf(draw(<GivenAnswer questions={[FORMAT, NAME]} outcome={outcome} />))
        .filter(({ tagName }) => tagName === "DT" || tagName === "DD")
        .map(({ textContent }) => textContent);
    expect(read({ answers: [{ choices: ["PDF"] }, {}] })).toEqual([
      "Which format?",
      "PDF",
      "Which name?",
      "question.noAnswer",
    ]);
    expect(read({ skipped: true })).toEqual(["Which format?", "PDF", "Word", "Which name?"]);
  });

  const text = (props: ComponentProps<typeof GivenAnswer>) =>
    draw(<GivenAnswer {...props} />).textContent;

  it("reads the questions with the reply, a skipped one included", () => {
    const answers = { answers: [{ choices: ["PDF"] }, { text: "x.pdf" }] };
    expect(text({ questions: [FORMAT, NAME], outcome: answers })).toBe(
      "Which format?PDFWhich name?x.pdf",
    );
    expect(text({ questions: [NAME], outcome: { skipped: true } })).toBe(
      "Which name?transcript.question.skipped",
    );
    expect(text({ outcome: { in_message: true } })).toBe("transcript.question.inMessage");
    // The run that asked is not always known.
    expect(text({ outcome: answers })).toBe("PDFx.pdf");
  });
});
