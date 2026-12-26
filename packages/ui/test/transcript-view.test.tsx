// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { ExternalToolFacts } from "../src/transcript/external-tool-block.tsx";
import {
  blockIndexOfEntry,
  transcriptBlocks,
  transcriptItems,
  type StepItem,
} from "../src/transcript/transcript-rows.ts";
import { StepRow } from "../src/transcript/step-row.tsx";
import { TranscriptMarkdownContext } from "../src/transcript/transcript-markdown.ts";
import { TranscriptTextContext } from "../src/transcript/transcript-text.ts";
import { scrollPlan } from "../src/transcript/transcript-scroll.ts";
import { TranscriptView } from "../src/transcript/transcript-view.tsx";

const entries: PublicTranscriptEntry[] = [
  {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "Summarize" }],
  },
  {
    id: "2",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "tool_call", id: "c1", name: "search", arguments: { q: "x" } }],
  },
  {
    id: "3",
    turn_id: "trn_1",
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id: "c1", response: "boom", is_error: true }],
  },
  { id: "4", turn_id: "trn_1", kind: "step", type: "compaction", level: "info", data: {} },
  {
    id: "5",
    turn_id: "trn_1",
    kind: "step",
    type: "retry",
    level: "info",
    data: { message: "hello" },
  },
  {
    id: "6",
    turn_id: "trn_1",
    kind: "step",
    type: "error",
    level: "error",
    data: { message: "quota" },
  },
  {
    id: "7",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "Done." }],
  },
];

const t = (key: string, params?: Record<string, string | number>) =>
  params?.count === undefined ? key : `${key}:${params.count}`;

describe("StepRow", () => {
  const row = (type: "log" | "warning", level: "info" | "warn", message: string) => {
    const step: PublicTranscriptEntry = {
      id: "1",
      turn_id: "trn_1",
      kind: "step",
      type,
      level,
      data: { message },
    };
    const [item] = transcriptItems([step], [], { running: false }) as StepItem[];
    return renderToStaticMarkup(
      <TranscriptTextContext value={{ t, locale: "en" }}>
        <StepRow item={item!} />
      </TranscriptTextContext>,
    );
  };

  it("shows a warning whole, and cuts a log's line", () => {
    const warning = row("warning", "warn", "A sentence");
    expect(warning).toContain("A sentence");
    expect(warning).not.toContain("truncate text-xs");
    expect(warning).toContain("h-auto");
    expect(row("log", "info", "A sentence")).not.toContain("h-auto");
  });
});

function render(props: Partial<Parameters<typeof TranscriptView>[0]> = {}, fold = true) {
  const blocks = transcriptBlocks(transcriptItems(entries, [], { running: false }), { fold });
  return renderToStaticMarkup(
    <TranscriptTextContext value={{ t, locale: "en" }}>
      <TranscriptView
        blocks={blocks}
        open={{}}
        onOpenChange={() => {}}
        running={false}
        aria-label="Journal"
        {...props}
      />
    </TranscriptTextContext>,
  );
}

describe("TranscriptView", () => {
  it("draws messages, a failed activity, a folded group of system steps and an error", () => {
    const html = render();
    expect(html).toContain('role="log"');
    expect(html).toContain("Summarize");
    expect(html).toContain("Done.");
    expect(html).toContain("tool.actions.done:1");
    expect(html).toContain("tool.reads.failed:1");
    expect(html).toContain("transcript.steps:2");
    expect(html).toContain("transcript.step.error");
    expect(html).toContain("quota");
    // Folded: the group's lines are not drawn until it opens.
    expect(html).not.toContain("hello");
  });

  it("opens the block holding the linked entry and marks its line", () => {
    const html = render({ focusEntryId: "5" });
    expect(html).toContain("hello");
    expect(html).toContain('data-entry-id="5"');
    expect(html).toContain("bg-accent/60");
  });

  it("draws a reply to an agent under what was asked, or says it was passed", () => {
    const view = (reply: { skipped: true } | { answers: { choices: string[] }[] }) => {
      const part = { type: "agent_answer" as const, runId: "run_1", agent: "Bilan" };
      const parts = [{ ...part, questions: [{ question: "Quelle période ?" }], reply }];
      const said = { id: "1", turn_id: "trn_1", kind: "message", role: "user", parts } as const;
      const items = transcriptItems([said], [], { running: false });
      return render({ blocks: transcriptBlocks(items, { fold: true }) });
    };
    const answered = view({ answers: [{ choices: ["Mois"] }] });
    expect(answered).toContain("transcript.question.answerTo");
    expect(answered).toContain("Quelle période ?");
    expect(answered).toContain("Mois");
    expect(answered).not.toContain("question.skipped");
    expect(view({ skipped: true })).toContain("transcript.question.skipped");
  });

  it("draws what the agent told its user whole, as its text, outside any group", () => {
    const told: PublicTranscriptEntry[] = [
      { id: "1", turn_id: "trn_1", kind: "step", type: "compaction", level: "info", data: {} },
      {
        id: "2",
        turn_id: "trn_1",
        kind: "step",
        type: "log",
        level: "info",
        data: { message: "Starting: **drafting** the speech.\nSecond line." },
      },
      {
        id: "3",
        turn_id: "trn_1",
        kind: "step",
        type: "log",
        level: "error",
        data: { message: "The source is down." },
      },
    ];
    const blocks = transcriptBlocks(transcriptItems(told, [], { running: false }), { fold: true });
    const view = (markdown?: (text: string) => React.ReactNode) => {
      const log = (
        <TranscriptView
          blocks={blocks}
          open={{}}
          onOpenChange={() => {}}
          running={false}
          aria-label="Journal"
        />
      );
      return renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          {markdown ? (
            <TranscriptMarkdownContext value={markdown}>{log}</TranscriptMarkdownContext>
          ) : (
            log
          )}
        </TranscriptTextContext>,
      );
    };
    const plain = view();
    // No group, no cut: both messages are on screen with nothing opened.
    expect(plain).not.toContain("transcript.steps");
    expect(plain).toContain("whitespace-pre-wrap");
    expect(plain).toContain("Second line.");
    expect(plain).toContain("The source is down.");
    expect(plain).toContain("text-destructive");
    expect(view((text) => <div data-markdown="">{text}</div>)).toContain(
      '<div data-markdown="">Starting: **drafting** the speech.',
    );
  });

  describe("a reasoning", () => {
    const reasoning = (id: string, part: Record<string, unknown>): PublicTranscriptEntry =>
      ({
        id,
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: [{ type: "reasoning", ...part }],
      }) as PublicTranscriptEntry;
    const call: PublicTranscriptEntry = {
      id: "8",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [{ type: "tool_call", id: "c2", name: "search", arguments: { q: "x" } }],
    };
    /** Every block open, the texts through a host's markdown. */
    const opened = (list: PublicTranscriptEntry[]) => {
      const blocks = transcriptBlocks(transcriptItems(list, [], { running: false }), {
        fold: true,
      });
      return renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          <TranscriptMarkdownContext value={(text) => <div data-markdown="">{text}</div>}>
            <TranscriptView
              blocks={blocks}
              open={Object.fromEntries(blocks.map((block) => [block.id, true]))}
              onOpenChange={() => {}}
              running={false}
              aria-label="Journal"
            />
          </TranscriptMarkdownContext>
        </TranscriptTextContext>,
      );
    };
    const count = (html: string, piece: string) => html.split(piece).length - 1;

    it("alone, opens on its text: one line, one disclosure", () => {
      const html = opened([
        reasoning("1", { content: "**Chercher.**\n\nPuis lire." }),
        reasoning("2", { content: "", redacted: true }),
        reasoning("3", { content: "Enfin répondre.\nEn deux lignes." }),
      ]);
      expect(count(html, "aria-expanded=")).toBe(1);
      // One label reads the first title (the markdown stub leaves the text's own first line raw);
      // under it each text whole, a withheld one named.
      expect(count(html, ">Chercher.<")).toBe(1);
      expect(html).toContain('<div data-markdown="">**Chercher.**');
      expect(html).toContain("En deux lignes.");
      expect(html).toContain("transcript.reasoning.redacted");
      // Each text stays the entry a link points at.
      expect(count(html, "data-entry-id=")).toBe(3);
    });

    it("beside a call, is a line of its own that opens its text", () => {
      const html = opened([reasoning("1", { content: "**Chercher.**\n\nPuis lire." }), call]);
      expect(html).toContain("tool.actions.done:1");
      // The activity, the reasoning, the call.
      expect(count(html, "aria-expanded=")).toBe(3);
      expect(count(html, ">Chercher.<")).toBe(1);
      // Its own line is folded: its text waits for the reader's click.
      expect(html).not.toContain("Puis lire.");
    });
  });

  it("draws every line flat when nothing folds, with each line's actions", () => {
    const html = render({ itemActions: (item) => <button>{`inspect ${item.id}`}</button> }, false);
    expect(html).toContain("hello");
    expect(html).toContain("inspect 5");
    expect(html).toContain("inspect tool:c1");
  });

  it("draws a run's system instructions as one folded line, opening to their text", () => {
    const system: PublicTranscriptEntry = {
      id: "0",
      turn_id: "trn_1",
      kind: "message",
      role: "system",
      parts: [{ type: "text", content: "## System\nYou are an agent." }],
    };
    const blocks = transcriptBlocks(transcriptItems([system, ...entries], [], { running: false }), {
      fold: true,
    });
    const view = (open: Record<string, boolean>, markdown?: (text: string) => React.ReactNode) => {
      const log = (
        <TranscriptView
          blocks={blocks}
          open={open}
          onOpenChange={() => {}}
          running={false}
          aria-label="Journal"
        />
      );
      return renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          {markdown ? (
            <TranscriptMarkdownContext value={markdown}>{log}</TranscriptMarkdownContext>
          ) : (
            log
          )}
        </TranscriptTextContext>,
      );
    };
    expect(blocks[0]).toMatchObject({ kind: "message", role: "system" });
    const folded = view({});
    expect(folded).toContain("transcript.system.label");
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).not.toContain("You are an agent.");
    expect(view({ "0": true })).toContain("You are an agent.");
    expect(view({ "0": true }, (text) => <div data-markdown="">{text}</div>)).toContain(
      '<div data-markdown="">## System',
    );
  });

  it("finds the block of an entry, a response by its call's block", () => {
    const blocks = transcriptBlocks(transcriptItems(entries, [], { running: false }), {
      fold: true,
    });
    expect(blockIndexOfEntry(blocks, "3")).toBe(blockIndexOfEntry(blocks, "2"));
    expect(blockIndexOfEntry(blocks, "nope")).toBe(-1);
  });
});

describe("scrollPlan", () => {
  const blocks = transcriptBlocks(transcriptItems(entries, [], { running: false }), { fold: true });
  const none = { positionedOn: null, followTail: false };
  const anchor = (id: string) => ({
    to: "anchor" as const,
    index: blockIndexOfEntry(blocks, id),
  });

  it("goes to the entry a link names, wherever the page it came with put it", () => {
    expect(scrollPlan({ blocks, anchorEntryId: "7", ...none })).toEqual({
      move: anchor("7"),
      positionedOn: "7",
    });
    // Blocks of the first page only: the entry is not held, nothing moves yet.
    expect(scrollPlan({ blocks: blocks.slice(0, 1), anchorEntryId: "7", ...none })).toEqual({
      move: null,
      positionedOn: null,
    });
  });

  it("positions once per link, and again when the link changes", () => {
    expect(
      scrollPlan({ blocks, anchorEntryId: "7", positionedOn: "7", followTail: false }).move,
    ).toBeNull();
    expect(
      scrollPlan({ blocks, anchorEntryId: "1", positionedOn: "7", followTail: false }).move,
    ).toEqual(anchor("1"));
  });

  it("forgets the link once none is followed, so following it again repositions", () => {
    const left = scrollPlan({ blocks, anchorEntryId: null, positionedOn: "7", followTail: false });
    expect(left).toEqual({ move: null, positionedOn: null });
    expect(scrollPlan({ blocks, anchorEntryId: "7", ...left, followTail: false }).move).toEqual(
      anchor("7"),
    );
  });

  it("follows the tail only when no link is waiting to be positioned", () => {
    expect(
      scrollPlan({ blocks, anchorEntryId: null, positionedOn: null, followTail: true }).move,
    ).toEqual({ to: "tail" });
    expect(
      scrollPlan({ blocks, anchorEntryId: "7", positionedOn: null, followTail: true }).move,
    ).toEqual(anchor("7"));
    expect(
      scrollPlan({ blocks: [], anchorEntryId: null, ...none, followTail: true }).move,
    ).toBeNull();
  });
});

describe("a run with external tools", () => {
  const asked: PublicTranscriptEntry = {
    id: "1",
    turn_id: "run_1",
    kind: "message",
    role: "assistant",
    parts: [
      {
        type: "tool_call",
        id: "c1",
        name: "ask_question",
        arguments: { q: "Which?" },
        client: true,
      },
    ],
  };
  const answered: PublicTranscriptEntry = {
    id: "1",
    turn_id: "run_2",
    kind: "message",
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: "c1",
        name: "ask_question",
        response: { content: [{ type: "text", text: "Blue" }] },
        is_error: false,
      },
    ],
  };
  const draw = (
    entry: PublicTranscriptEntry | PublicTranscriptEntry[],
    { running = false, facts }: { running?: boolean; facts?: ExternalToolFacts } = {},
  ) =>
    renderToStaticMarkup(
      <TranscriptTextContext value={{ t, locale: "en" }}>
        <TranscriptView
          blocks={transcriptBlocks(
            transcriptItems([entry].flat(), [], { running, handsOver: !running }),
            { fold: true },
          )}
          open={{}}
          onOpenChange={() => {}}
          running={running}
          externalTool={facts && (() => facts)}
          aria-label="Journal"
        />
      </TranscriptTextContext>,
    );

  it("shows the call and its arguments in a frame, with nothing to open", () => {
    const html = draw(asked);
    expect(html).toContain("ask_question");
    expect(html).toContain("Which?");
    expect(html).toContain("transcript.externalTool.called");
    expect(html).not.toContain("tool.actions.done");
    expect(html).not.toContain("text-destructive");
    expect(html).not.toContain("aria-expanded");
  });

  it("shows a number as it is, and the head of arguments served cut", () => {
    const withArguments = (args: unknown) =>
      draw({
        ...asked,
        parts: [{ type: "tool_call", id: "c1", name: "book", arguments: args, client: true }],
      } as PublicTranscriptEntry);
    expect(withArguments({ minutes: 30 })).toContain('whitespace-pre-wrap">30</p>');
    const cut = withArguments({
      __truncated: true,
      reason: "size",
      bytes: 9_000,
      limit: 2_048,
      preview: "THE HEAD…(truncated, 9000 bytes)",
    });
    expect(cut).toContain("THE HEAD…(truncated, 9000 bytes)");
    expect(cut).not.toContain("__truncated");
  });

  it("says the call runs while the run goes, and why one was refused", () => {
    const running = draw(asked, { running: true });
    expect(running).toContain("common:status.running");
    expect(running).not.toContain("externalTool.called");
    const refusal: PublicTranscriptEntry = {
      ...answered,
      id: "2",
      parts: [{ type: "tool_call_response", id: "c1", response: "Bad argument", is_error: true }],
    };
    const refused = draw([asked, refusal]);
    expect(refused).toContain("transcript.tool.failed");
    expect(refused).toContain("Bad argument");
  });

  it("shows the result under the tool's name, its content in view", () => {
    const html = draw(answered);
    expect(html).toContain("ask_question");
    expect(html).toContain("Blue");
    expect(html).toContain("transcript.externalTool.received");
    expect(html).not.toContain("tool.actions.done");
  });

  it("adds what the host knows of it", () => {
    const html = draw(asked, { facts: { awaited: true, note: "Awaited from Kiosk" } });
    expect(html).toContain("transcript.externalTool.awaited");
    expect(html).toContain("Awaited from Kiosk");
  });
});
