// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { ExternalToolFacts } from "../src/transcript/external-tool-block.tsx";
import {
  transcriptBlocks,
  transcriptItems,
  type MessageItem,
  type StepItem,
} from "../src/transcript/transcript-rows.ts";
import { InstructionsText } from "../src/transcript/instructions-block.tsx";
import { StepRow } from "../src/transcript/step-row.tsx";
import { TranscriptMarkdownContext } from "../src/transcript/transcript-markdown.ts";
import { TranscriptTextContext } from "../src/transcript/transcript-text.ts";
import { TranscriptScrollContext } from "../src/transcript/transcript-scroll.ts";
import { TranscriptBlocks } from "../src/transcript/transcript-view.tsx";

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
  type Step = Extract<PublicTranscriptEntry, { kind: "step" }>;
  const row = (of: Pick<Step, "type" | "level" | "data">, onOpen?: () => void) => {
    const step: Step = { id: "1", turn_id: "trn_1", kind: "step", ...of };
    const [item] = transcriptItems([step], [], { running: false }) as StepItem[];
    return renderToStaticMarkup(
      <TranscriptTextContext value={{ t, locale: "en" }}>
        <StepRow item={item!} onOpen={onOpen} />
      </TranscriptTextContext>,
    );
  };

  it("shows a warning's sentence whole, its label for a screen reader alone, and cuts a log's line", () => {
    const data = { message: "A sentence" };
    const warning = row({ type: "warning", level: "warn", data });
    expect(warning).toContain('class="sr-only">transcript.step.warning<');
    expect(warning).toContain(">A sentence<");
    expect(warning).not.toContain("truncate");
    expect(row({ type: "log", level: "info", data })).toMatch(/truncate[^>]*>A sentence</);
  });

  it("names the deadline over what the agent was told of it", () => {
    const html = row({
      type: "deadline",
      level: "warn",
      data: { message: "Hurry", fraction: 0.8 },
    });
    expect(html).toMatch(/<p[^>]*>transcript\.step\.deadline<\/p><p[^>]*>Hurry<\/p>/);
  });

  it("is a button where what it says opens elsewhere", () => {
    const output = { type: "output", level: "info", data: { output: { total: 42 } } } as const;
    expect(row(output, () => {})).toMatch(/<button.*transcript\.step\.output.*<\/button>/);
    expect(row(output)).not.toContain("<button");
  });
});

const items = transcriptItems(entries, [], { running: false });

function render(props: Partial<Parameters<typeof TranscriptBlocks>[0]> = {}) {
  return renderToStaticMarkup(
    <TranscriptTextContext value={{ t, locale: "en" }}>
      <TranscriptBlocks
        blocks={transcriptBlocks(items)}
        open={{}}
        onOpenChange={() => {}}
        running={false}
        {...props}
      />
    </TranscriptTextContext>,
  );
}

describe("TranscriptBlocks", () => {
  it("draws messages, a failed activity and an error, no routine step", () => {
    const html = render();
    expect(html).toContain("transcript.role.user");
    // What the run was given to read is named: its text is read elsewhere.
    expect(html).not.toContain("Summarize");
    expect(html).toContain("Done.");
    expect(html).toContain("tool.actions.done:1");
    expect(html).toContain("tool.reads.failed:1");
    expect(html).toContain("transcript.step.error");
    expect(html).toContain("quota");
    expect(html).not.toContain("hello");
    expect(html).not.toContain("transcript.step.compaction");
  });

  it("opens the block holding the linked item, and marks its line, open", () => {
    const html = render({ focusItemId: "tool:c1" });
    expect(html.split('aria-current="true"')).toHaveLength(2);
    expect(html).toContain('data-item-id="tool:c1" aria-current="true"');
    // What the call answered.
    expect(html).toContain("boom");
    expect(render()).not.toContain("boom");
    expect(render({ focusItemId: "tool:c1", open: { "tool:c1": false } })).not.toContain("boom");
  });

  it("names a line by its item, whatever entries it stands for", () => {
    expect(render({ focusItemId: "2" })).not.toContain("aria-current");
    expect(render({ focusItemId: "1" })).toContain('data-item-id="1" aria-current="true"');
  });

  it("draws a reply to an agent under what was asked, or says it was passed", () => {
    const view = (reply: { skipped: true } | { answers: { choices: string[] }[] }) => {
      const part = { type: "agent_answer" as const, runId: "run_1", agent: "Bilan" };
      const parts = [{ ...part, questions: [{ question: "Quelle période ?" }], reply }];
      const said = { id: "1", turn_id: "trn_1", kind: "message", role: "user", parts } as const;
      const items = transcriptItems([said], [], { running: false });
      return renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          <InstructionsText item={items[0] as MessageItem} />
        </TranscriptTextContext>,
      );
    };
    const answered = view({ answers: [{ choices: ["Mois"] }] });
    expect(answered).toContain("Quelle période ?");
    expect(answered).toContain("Mois");
    expect(view({ skipped: true })).toContain("transcript.question.skipped");
  });

  it("draws what the agent told its user whole, as its text, a line each", () => {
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
    const blocks = transcriptBlocks(transcriptItems(told, [], { running: false }));
    const view = (markdown?: (text: string) => React.ReactNode) => {
      const log = (
        <TranscriptBlocks blocks={blocks} open={{}} onOpenChange={() => {}} running={false} />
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
    // No cut: both messages are on screen with nothing opened.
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
      const blocks = transcriptBlocks(transcriptItems(list, [], { running: false }));
      return renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          <TranscriptMarkdownContext value={(text) => <div data-markdown="">{text}</div>}>
            <TranscriptBlocks
              blocks={blocks}
              open={Object.fromEntries(blocks.map((block) => [block.id, true]))}
              onOpenChange={() => {}}
              running={false}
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
      // Each text stays a line a link points at.
      expect(count(html, "data-item-id=")).toBe(3);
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

  it("draws items that open elsewhere a line each, one button in each, nothing to unfold", () => {
    const html = render({
      blocks: items,
      onOpenItem: () => {},
      trailing: (item) => <i>{`end ${item.id}`}</i>,
    });
    const lines = html.split("data-item-id=").slice(1);
    expect(lines).toHaveLength(items.length);
    for (const line of lines) expect(line.split("<button")).toHaveLength(2);
    expect(html).not.toContain("aria-expanded");
    // A text read whole has no line to end.
    expect(html.match(/end [^<]*/g)).toEqual(["end 1", "end tool:c1", "end 4", "end 5", "end 6"]);
  });

  it("opens nothing of what is still being written", () => {
    const live = {
      ...{ turn_id: "trn_1", message: "m", seq: 1 },
      parts: [
        { index: 0, type: "reasoning" as const, content: "Je cherche" },
        { index: 1, type: "text" as const, content: "Voici" },
      ],
    };
    const writing = transcriptItems([], [live], { running: true });
    expect(writing).toHaveLength(2);
    expect(render({ blocks: writing, onOpenItem: () => {}, open: {} })).not.toContain(
      "cursor-pointer",
    );
  });

  it("draws a run's system instructions as one line, and their text as it was sent", () => {
    const system: PublicTranscriptEntry = {
      id: "0",
      turn_id: "trn_1",
      kind: "message",
      role: "system",
      parts: [
        { type: "text", content: "## System\nYou are an agent." },
        { type: "text", content: "## Tools\nNone." },
      ],
    };
    const [item] = transcriptItems([system, ...entries], [], { running: false });
    expect(item).toMatchObject({ kind: "message", role: "system" });
    const line = render({ blocks: [item!] });
    expect(line).toContain("transcript.system.label");
    expect(line).not.toContain("You are an agent.");
    // Its parts as one text, whatever the host draws an answer in.
    const sent = renderToStaticMarkup(
      <TranscriptMarkdownContext value={(text) => <div data-markdown="">{text}</div>}>
        <InstructionsText item={item as MessageItem} />
      </TranscriptMarkdownContext>,
    );
    expect(sent).toMatch(/>## System\nYou are an agent\.\n\n## Tools\nNone\.<\/pre>/);
    expect(sent).not.toContain("data-markdown");
  });

  it("says after an activity's calls that the model thinks, names it by its first title", () => {
    const line = (parts: { type: "reasoning"; content: string }[], calls = entries.slice(1, 3)) => {
      const live = {
        turn_id: "trn_1",
        message: "m",
        seq: 1,
        parts: parts.map((part) => ({ index: 0, ...part })),
      };
      const running = { running: true };
      const html = render({
        blocks: transcriptBlocks(transcriptItems(calls, parts.length ? [live] : [], running)),
        ...running,
      });
      return html
        .match(/([^<>]*)(?:<span class=")?[^"]*shimmer-text">([^<]*)</)
        ?.slice(1)
        .join("");
    };
    const after = "tool.actions.done:1 · reasoning.next";
    expect(line([])).toBe(after);
    expect(line([{ type: "reasoning", content: "Look for" }])).toBe(after);
    expect(line([{ type: "reasoning", content: "**Sort.**\nBy date" }])).toBe("Sort.");
    expect(line([{ type: "reasoning", content: "Look for" }], [])).toBe("reasoning.done");
  });

  it("shows what an activity's calls act on from the first call made, each subject once", () => {
    const call = (id: string, subjectId: string): PublicTranscriptEntry => ({
      id: `call-${id}`,
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id,
          name: "call_integration_tool",
          arguments: {},
          presentation: {
            call: "remote_tool",
            title: "Search",
            subject: { kind: "integration", id: subjectId },
          },
        },
      ],
    });
    const response = (id: string): PublicTranscriptEntry => ({
      id: `response-${id}`,
      turn_id: "trn_1",
      kind: "message",
      role: "tool",
      parts: [{ type: "tool_call_response", id, response: "ok", is_error: false }],
    });
    const glyphs = (list: PublicTranscriptEntry[], running = true) =>
      render({ blocks: transcriptBlocks(transcriptItems(list, [], { running })), running }).split(
        "lucide-puzzle",
      ).length - 1;
    const first = [call("a", "@acme/web"), response("a")];
    const both = [...first, call("b", "@acme/web"), call("c", "@acme/mail")];
    expect(glyphs(first.slice(0, 1))).toBe(1);
    // Between two calls, while the model thinks.
    expect(glyphs(first)).toBe(1);
    expect(glyphs(both)).toBe(2);
    expect(glyphs([...both, response("b"), response("c")], false)).toBe(2);
  });

  it("ends the line at work with the loader where its host asks for one, and that line alone", () => {
    const call = (id: string, callId: string): PublicTranscriptEntry => ({
      id,
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [
        { type: "text", content: `Before ${callId}.` },
        { type: "tool_call", id: callId, name: "search", arguments: {} },
      ],
    });
    const loader = <b>loader</b>;
    const draw = (props: { running: boolean; loader?: React.ReactNode }) =>
      render({
        blocks: transcriptBlocks(
          transcriptItems([call("1", "a"), call("2", "b")], [], {
            running: props.running,
          }),
        ),
        ...props,
      });
    const html = draw({ running: true, loader });
    expect(html.split("loader")).toHaveLength(2);
    // Last on the line, past its control: nothing on it moves as the loader leaves or its clock widens.
    expect(html.slice(html.indexOf("Before b."))).toContain("</button><b>loader</b></div>");
    expect(draw({ running: false, loader })).not.toContain("loader");
  });

  it("leads an activity with an icon where its host asks for one", () => {
    const icon = "lucide-sparkles";
    expect(render()).not.toContain(icon);
    expect(render({ slots: { activityIcon: true } })).toContain(icon);
  });
});

describe("a long transcript, scrolled by what holds it", () => {
  const long = Array.from({ length: 5000 }, (_, index): PublicTranscriptEntry => ({
    id: String(index + 1),
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: `Line ${index + 1}` }],
  }));
  const blocks = transcriptBlocks(transcriptItems(long, [], { running: false }));
  const mounted = (focusItemId?: string) =>
    renderToStaticMarkup(
      <TranscriptTextContext value={{ t, locale: "en" }}>
        <TranscriptScrollContext value={{ element: null }}>
          <TranscriptBlocks
            blocks={blocks}
            open={{}}
            onOpenChange={() => {}}
            running={false}
            focusItemId={focusItemId}
          />
        </TranscriptScrollContext>
      </TranscriptTextContext>,
    ).match(/data-item-id="\d+:0"/g)!;

  it("mounts the lines near the screen alone", () => {
    expect(mounted().length).toBeLessThan(60);
  });

  it("mounts the line a link names, wherever it is", () => {
    expect(mounted("2501:0")).toHaveLength(mounted().length + 1);
    expect(mounted("2501:0")).toContain('data-item-id="2501:0"');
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
        <TranscriptBlocks
          blocks={transcriptBlocks(
            transcriptItems([entry].flat(), [], { running, handsOver: !running }),
          )}
          open={{}}
          onOpenChange={() => {}}
          running={running}
          externalTool={facts && (() => facts)}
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
