// SPDX-License-Identifier: Apache-2.0

/**
 * An assistant reply through the whole `Thread`, as the chat page mounts it: drawn by the shared
 * transcript renderer (activities, warnings, nested runs, by the Journal's rule) inside
 * assistant-ui's message, with what the chat adds through its slots. SSR only: the runtime
 * derives every message status during render, and an activity is folded until its reader opens
 * it, a click this DOM-less harness cannot drive (the context panel's reveal opens it instead).
 */

import { afterEach, describe, expect, it } from "bun:test";
import type * as React from "react";
import { renderToString } from "react-dom/server";
import { ThreadPrimitive, useAui } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";

import {
  ChatHostProvider,
  ChatTransportProvider,
  ReplyTraceProvider,
  type ChatHost,
} from "../src/ui/runtime-context.ts";
import type { PendingTurn } from "../src/ui/chat-thread.ts";
import { Thread } from "../src/ui/thread.tsx";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { forgetRevealedToolCalls, revealThreadItem } from "../src/ui/reveal-tool-call.ts";
import { setActivityAutoOpenEnabled } from "@appstrate/ui/transcript/activity-auto-open";
import { transportOf } from "./fake-request.ts";
import { testHost } from "./test-host.ts";
import {
  ThreadRuntime,
  assistantEntry,
  inTurn,
  questionPart,
  runResponse,
  stepEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const host = testHost({
  t: (key, options) => (options?.count === undefined ? key : `${key}:${options.count}`),
});
const transport = transportOf(() => ({ "X-Org-Id": "org_1", "X-Space-Id": "spc_1" }), null);

function render(
  entries: readonly PublicTranscriptEntry[],
  {
    running = false,
    live = [],
    pending = [],
    chatHost = host,
    traced = null,
    thread,
  }: {
    running?: boolean;
    live?: LiveTranscriptMessage[];
    pending?: readonly PendingTurn[];
    chatHost?: ChatHost;
    /** The reply the panel's Trace is open on. */
    traced?: string | null;
    thread?: Partial<React.ComponentProps<typeof Thread>>;
  } = {},
) {
  const messages = threadOf([userEntry("e_user", "Bonjour"), ...entries], {
    running,
    live,
    pending,
  });
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={chatHost}>
        <ChatTransportProvider value={transport}>
          <ReplyTraceProvider value={{ shown: traced, open: () => {} }}>
            <ThreadRuntime messages={messages} isRunning={running}>
              <Thread messageQueue={createMessageQueue()} {...thread} />
            </ThreadRuntime>
          </ReplyTraceProvider>
        </ChatTransportProvider>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;
const statusRegions = (html: string) => count(html, 'data-testid="turn-status"');
/** A reply's row, by the class that gives it its height. */
const ROW = /<div class="(mt-1 flex h-11 [^"]*)">/;
/** The pattern's own group comes with each. */
const rows = (html: string) => (html.split(ROW).length - 1) / 2;
/** The reply `html` draws: its lines, then its one row, which the thread's own content follows. */
function parts(html: string) {
  const reply = html.slice(html.indexOf("group flex flex-col py-2"));
  const [above, rowClass, row, ...more] = reply.split(ROW);
  expect(more).toEqual([]);
  // What gives the lines their height: their boxes, whatever each one says.
  return { html, above: above!, row: row!, rowClass, lines: above!.match(/<(?:div|button|p)\b/g) };
}
const disclosures = (html: string) => count(html, "aria-expanded=");

const search = (id: string) => toolCallPart(id, "search", { query: "x" }, { lookup: true });
const answered = (id: string, response: unknown = { results: [] }) =>
  toolEntry(`e_r_${id}`, [toolResponsePart(id, response, { duration_ms: 5 })]);
const runCall = (id: string, args: Record<string, unknown> = { scope: "@acme", name: "digest" }) =>
  toolCallPart(id, "start_run", args);

const globals = globalThis as { document?: unknown; CSS?: unknown };
afterEach(() => {
  forgetRevealedToolCalls(["e_a2:0"]);
  setActivityAutoOpenEnabled(false);
  delete globals.document;
  delete globals.CSS;
});

describe("a settled reply", () => {
  const settled = [
    assistantEntry("e_a1", [{ type: "reasoning", content: "**Chercher.**\n\nPuis lire." }]),
    assistantEntry("e_a2", [search("c1"), search("c2")]),
    answered("c1"),
    answered("c2"),
    assistantEntry("e_a3", "Voici **le résultat**."),
    turnEndEntry("e_end"),
  ];

  it("draws its activity as one folded line counting its calls, then the answer as markdown", () => {
    const html = render(settled);
    expect(disclosures(html)).toBe(1);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("tool.reads.done:2");
    expect(html).toContain("<strong>le résultat</strong>");
    expect(html.indexOf("tool.reads.done")).toBeLessThan(html.indexOf("le résultat"));
    expect(statusRegions(html)).toBe(0);
  });

  it("opens the activity of the call the context panel reveals, not of another one of its id", () => {
    const looked: string[] = [];
    const thread = {
      querySelector: (selector: string) => {
        looked.push(selector);
        return null;
      },
    };
    globals.document = { querySelector: () => thread };
    globals.CSS = { escape: (value: string) => value };
    revealThreadItem({ kind: "call", id: "e_a2:0" });
    expect(looked).toEqual(['[data-thread-item-id="e_a2:0"]']);
    const turn = (n: number) => [
      userEntry(`e_u${n}`, "encore"),
      assistantEntry(`e_a${n}`, [search("c1")]),
      toolEntry(`e_r${n}`, [toolResponsePart("c1", { results: [] })]),
      turnEndEntry(`e_end${n}`),
    ];
    const html = render([...turn(1), ...turn(2)]);
    expect(count(html, 'aria-expanded="true"')).toBe(1);
    expect(html).toContain('data-thread-item-id="e_a2:0"');
    expect(html).not.toContain('data-thread-item-id="e_a1:0"');
  });

  it("opens the activity holding a call the context panel reveals, each call a button opening it", () => {
    globals.document = {
      querySelector: (selector: string) =>
        selector === "[data-chat-thread]" ? { querySelector: () => null } : null,
    };
    globals.CSS = { escape: (value: string) => value };
    revealThreadItem({ kind: "call", id: "e_a2:0" });
    const html = render(settled);
    expect(html).toContain('aria-expanded="true"');
    expect(count(html, "data-thread-item-id=")).toBe(2);
    // A call's line is no disclosure: its detail is the context panel's.
    const line = html.match(/data-thread-item-id="e_a2:0"[^>]*>.*?<button([^>]*)>/s)?.[1] ?? "";
    expect(line).not.toContain("aria-expanded");
  });

  it("leaves the platform's routine steps to the Trace, and shows a warning on its own", () => {
    const html = render([
      stepEntry("e_s1", "compaction", { summary: "résumé" }),
      stepEntry("e_s2", "warning", { message: "sans suite" }, "info"),
      stepEntry("e_s3", "warning", { message: "attention" }, "warn"),
      assistantEntry("e_a", "fin"),
      turnEndEntry("e_end"),
    ]);
    expect(html).not.toContain("transcript.step.compaction");
    expect(html).not.toContain("sans suite");
    expect(html).toContain("attention");
  });

  it("counts the events of the turn that were lost", () => {
    const html = render([
      stepEntry("e_s1", "warning", { code: "events_lost", message: "m", count: 2 }, "warn"),
      turnEndEntry("e_end"),
    ]);
    expect(html).toContain("transcript.step.warning.events_lost:2");
  });

  it("says a stopped turn was stopped", () => {
    const html = render([
      assistantEntry("e_a", "début"),
      turnEndEntry("e_end", { finish_reason: "cancelled" }),
    ]);
    expect(html).toContain("turn.notice.cancelled");
  });

  it("draws an image the model wrote as a link, never fetched, and none nested in a link", () => {
    const html = render([
      assistantEntry(
        "e_a",
        "![graph](https://attacker.example/?d=1) [![badge](https://img.example/b.png)](https://site.example/)",
      ),
      turnEndEntry("e_end"),
    ]);
    expect(html).not.toContain("<img");
    expect(html).toContain('href="https://attacker.example/?d=1"');
    expect(html).toContain(">graph<");
    expect(html).toContain('href="https://site.example/"');
    expect(html).not.toContain("https://img.example/b.png");
    expect(html).toContain(">badge<");
  });

  it("says an answer is partial when the step budget cut the turn", () => {
    const html = render([
      assistantEntry("e_a", "début"),
      turnEndEntry("e_end", { tool_step_budget_reached: true }),
    ]);
    expect(html).toContain("turn.notice.stepLimit");
    expect(render([assistantEntry("e_a", "x"), turnEndEntry("e_end")])).not.toContain(
      "turn.notice.stepLimit",
    );
  });
});

describe("a question refused in its own message", () => {
  it("is drawn as nothing, what the assistant says after it where it stands", () => {
    const { above } = parts(
      render([
        assistantEntry("e_a1", [questionPart("c_q", { question: "Quel nom ?" })]),
        toolEntry("e_r1", [toolResponsePart("c_q", "Too many questions", { is_error: true })]),
        assistantEntry("e_a2", "Je choisis **Budget**."),
        turnEndEntry("e_end"),
      ]),
    );
    expect(above).toContain("<strong>Budget</strong>");
    expect(above).not.toMatch(/ask_user|Quel nom|Too many|aria-expanded/);
  });
});

describe("a running reply", () => {
  const writing = (...parts: LiveTranscriptMessage["parts"]): LiveTranscriptMessage[] => [
    { turn_id: "trn_1", message: "m_live", seq: 1, parts },
  ];
  const launched = [
    assistantEntry("e_a", [runCall("c_run")]),
    stepEntry("e_l", "run_launched", {
      tool_call_id: "c_run",
      runId: "run_1",
      spaceId: "spc_1",
      packageId: "@acme/digest",
    }),
  ];

  /**
   * Each moment of a turn, the step its status announces, and where its one loader is: on the line
   * at work, in the row under the lines, or nowhere, when what is drawn says enough.
   */
  type Moment = [
    moment: string,
    step: string | null,
    loader: "line" | "row" | null,
    entries: Parameters<typeof render>[0],
    live?: LiveTranscriptMessage[],
  ];
  const moments: Moment[] = [
    ["has only started", "reasoning.running", "row", []],
    [
      "thinks",
      "Lire le fichier.",
      "line",
      [],
      writing({ index: 0, type: "reasoning", content: "**Lire le fichier.**\nPuis" }),
    ],
    [
      "writes calls",
      "tool.preparing:2",
      "line",
      [],
      writing(
        ...["c1", "c2"].map((id, index) => ({
          index,
          type: "tool_call" as const,
          id,
          name: "acme_gmail__api_call",
          content: '{"target":',
        })),
      ),
    ],
    ["calls", "tool.name.search", "line", [assistantEntry("e_a", [search("c1")])]],
    [
      "thinks after a call",
      "reasoning.running",
      "line",
      [assistantEntry("e_a", [search("c1")]), answered("c1")],
    ],
    ["waits on a run", "@acme/digest", null, launched],
    [
      "calls while a run goes",
      "tool.name.search",
      "line",
      [assistantEntry("e_a", [search("c1"), runCall("c_run")])],
    ],
    [
      "goes on from an ended run",
      "reasoning.running",
      "row",
      [
        ...launched,
        toolEntry("e_r", [
          toolResponsePart("c_run", { id: "run_1", status: "success", packageId: "@acme/digest" }),
        ]),
      ],
    ],
    [
      "writes",
      "turn.writing",
      null,
      [assistantEntry("e_a", [search("c1")]), answered("c1")],
      writing({ index: 0, type: "text", content: "Voici" }),
    ],
    [
      "asks the person",
      null,
      null,
      [assistantEntry("e_a", [questionPart("c_q", { question: "Quel nom ?" })])],
    ],
  ];
  for (const [moment, step, loader, entries, live] of moments) {
    const place = loader ? `with one loader, in its ${loader}` : "without a loader";
    it(`says that it works while it ${moment}, ${place}`, () => {
      const { above, row, html } = parts(render(entries, { running: true, live }));
      expect(statusRegions(html)).toBe(1);
      expect(statusRegions(row)).toBe(1);
      const [status] = row.slice(row.indexOf('data-testid="turn-status"')).split("</div>");
      const announced = [...status!.matchAll(/class="sr-only">([^<]*)</g)].map(([, said]) => said);
      expect(announced).toEqual(step === null ? [] : [step]);
      expect(count(above, 'class="spark"')).toBe(loader === "line" ? 1 : 0);
      expect(count(row, 'class="spark"')).toBe(loader === "row" ? 1 : 0);
      expect(row.includes('shimmer-text">reasoning.running<')).toBe(loader === "row");
      // Neither a model nor a copy before there is an answer.
      expect(row).not.toContain("common:btn.copy");
    });
  }

  it("ends with its model and its copy in the same row, the lines above as they were", () => {
    const OPUS = turnEndEntry("e_end", { model_label: "Opus" });
    // A static render draws the text still being revealed empty: none ends these.
    const ends = [
      [
        assistantEntry("e_a", [{ type: "text", content: "Je cherche." }, search("c1")]),
        answered("c1"),
      ],
      [
        ...launched,
        toolEntry("e_r", [
          toolResponsePart("c_run", { id: "run_1", status: "success", packageId: "@acme/digest" }),
        ]),
      ],
    ];
    for (const entries of ends) {
      const during = parts(render(entries, { running: true }));
      const after = parts(render([...entries, OPUS]));
      expect(after.lines).toEqual(during.lines);
      expect(after.rowClass).toBe(during.rowClass);
      expect(statusRegions(after.html)).toBe(0);
      expect(after.row).toContain("model.answeredBy");
      expect(after.row).toContain("common:btn.copy");
    }
  });

  it("opens the activity it is on for a reader who follows it", () => {
    setActivityAutoOpenEnabled(true);
    const html = render([assistantEntry("e_a", [search("c1")])], { running: true });
    expect(html).toContain('aria-expanded="true"');
    expect(count(html, "data-thread-item-id=")).toBe(1);
  });

  it("keeps a reasoning folded on its line while it is written, as once it is", () => {
    setActivityAutoOpenEnabled(true);
    const live = writing({ index: 0, type: "reasoning", content: "**Trier.**\n\nPar date." });
    const html = render([assistantEntry("e_a", [search("c1")]), answered("c1")], {
      running: true,
      live,
    });
    expect(count(html, "Trier.")).toBeGreaterThan(0);
    expect(html).not.toContain("Par date.");
  });

  it("counts the calls being written on the turn's one line, naming none", () => {
    const [, , , , live] = moments.find(([moment]) => moment === "writes calls")!;
    const html = render([], { running: true, live });
    expect(html).toContain("tool.preparing:2");
    expect(html).not.toContain("acme_gmail__api_call");
    expect(disclosures(html)).toBe(disclosures(render([], { running: true })));
  });
});

describe("a run the reply launched", () => {
  it("is its own block, outside any activity, starting until its call answers", () => {
    const html = render([assistantEntry("e_a", [runCall("c_run")])], { running: true });
    expect(html).toContain("@acme/digest");
    expect(html).toContain("run.starting");
    expect(html).not.toContain("tool.reads");
  });

  it("is the run its response names: folded, its status said, its page one click away", () => {
    const html = render([
      assistantEntry("e_a", [runCall("c_run")]),
      toolEntry("e_r", [
        toolResponsePart(
          "c_run",
          { id: "run_1", status: "success", packageId: "@acme/digest" },
          { acted_space_ids: ["spc_1"] },
        ),
      ]),
      assistantEntry("e_b", "Terminé."),
      turnEndEntry("e_end"),
    ]);
    expect(html).toContain('data-run-id="run_1"');
    // Its line and its announcement say it alike.
    expect(count(html, "transcript.run.ended")).toBe(2);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/digest/runs/run_1"');
    expect(statusRegions(html)).toBe(0);
  });

  it("is the run the platform recorded, before its call answers", () => {
    const html = render(
      [
        assistantEntry("e_a", [runCall("c_run")]),
        stepEntry("e_l", "run_launched", {
          tool_call_id: "c_run",
          runId: "run_1",
          spaceId: "spc_1",
          packageId: "@acme/digest",
        }),
      ],
      { running: true },
    );
    expect(html).toContain('data-run-id="run_1"');
    expect(html).not.toContain("run.starting");
    expect(html).toContain('/agents/@acme/digest/runs/run_1"');
    // The record itself draws no line: no system step of the turn.
    expect(html).not.toContain("run_launched");
  });

  it("follows the reader's choice like the activity: folded in flight, open for who follows the work", () => {
    const entries = [
      assistantEntry("e_a", [runCall("c_run")]),
      stepEntry("e_l", "run_launched", {
        tool_call_id: "c_run",
        runId: "run_1",
        spaceId: "spc_1",
        packageId: "@acme/digest",
      }),
    ];
    const folded = render(entries, { running: true });
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).not.toContain('aria-expanded="true"');
    setActivityAutoOpenEnabled(true);
    expect(render(entries, { running: true })).toContain('aria-expanded="true"');
  });

  it("stands with those its message launched too", () => {
    const launched = [
      assistantEntry("e_a", [runCall("c_1"), runCall("c_2"), runCall("c_3")]),
      toolEntry("e_r", [
        toolResponsePart("c_1", { id: "run_1", status: "failed", packageId: "@acme/digest" }),
      ]),
    ];
    const html = render(launched, { running: true });
    expect(html).toContain("transcript.runs.together:3");
    expect(html).toContain("transcript.runs.finished:1");
    expect(html).toContain("transcript.run.failures:1");
    // The context panel finds each of them.
    for (const index of [0, 1, 2]) {
      expect(html).toContain(`data-thread-item-id="e_a:${index}"`);
    }
  });

  it("says a launch cut before its answer was interrupted, on its line and aloud", () => {
    const html = render([
      assistantEntry("e_a", [runCall("c_run")]),
      turnEndEntry("e_end", { finish_reason: "cancelled" }),
    ]);
    expect(count(html, "run.launchInterrupted")).toBe(2);
    expect(html).not.toContain("run.starting");
  });

  it("says a launch that started no run failed", () => {
    const html = render([
      assistantEntry("e_a", [runCall("c_run")]),
      toolEntry("e_r", [toolResponsePart("c_run", { error: "refusé" }, { is_error: true })]),
      turnEndEntry("e_end"),
    ]);
    expect(html).toContain("run.launchFailed");
    expect(html).not.toContain("data-run-id=");
  });
});

describe("an agent's answer shown to the person", () => {
  const OPUS = { model_label: "Opus" };
  const SIGNATURE = 'class="sr-only">model.answeredBy';
  const naming = testHost({
    t: (key, options) =>
      options?.agent === undefined ? host.t(key, options) : `${key}:${options.agent}`,
  });
  const draw = (entries: PublicTranscriptEntry[], options: Parameters<typeof render>[1] = {}) =>
    render(entries, { chatHost: naming, ...options });
  const continueCall = (id: string, agent: string) =>
    toolCallPart(id, "continue_run", { agent, answer_to: "user" });
  const FRAME = 'aria-label="run.answerFrom:';
  const digest = { id: "run_1", files: [{ id: "file_report1", name: "bilan.pdf" }] };
  const answer = (shown = true, text = "Trois points **urgents**.") =>
    toolEntry("e_r1", [toolResponsePart("c_1", runResponse(digest, { text, shown }))]);
  const alone = [
    assistantEntry("e_a", [continueCall("c_1", "digest")]),
    answer(),
    turnEndEntry("e_end", OPUS),
  ];
  /** What the copy button of each reply copies. */
  function copied(entries: PublicTranscriptEntry[]) {
    const Copied = () => <pre>{useAui().message().getCopyText()}</pre>;
    return renderToString(
      <ThreadRuntime messages={threadOf(entries)}>
        <ThreadPrimitive.Messages
          components={{ UserMessage: () => null, AssistantMessage: Copied }}
        />
      </ThreadRuntime>,
    );
  }

  /** The parts of `html`, each found, in the order they are drawn. */
  function expectInOrder(html: string, parts: string[]) {
    const places = parts.map((part) => html.indexOf(part));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  }

  it("stands under its run's line: the run's files, then its text as markdown", () => {
    const html = draw(alone);
    expect(count(html, FRAME)).toBe(1);
    expectInOrder(html, [
      'data-run-id="run_1"',
      'aria-expanded="false"',
      ">@acme/digest<",
      "transcript.run.ended",
      'href="/o/acme/s/all/agents/@acme/digest/runs/run_1"',
      FRAME,
      "bilan.pdf",
      "Trois points <strong>urgents</strong>.",
    ]);
    // The line alone names the run, opens it and links to it.
    expect(count(html, ">@acme/digest<")).toBe(1);
    expect(count(html, 'aria-label="run.openPage · @acme/digest"')).toBe(1);
    expect(disclosures(html)).toBe(1);
    // The files stand in the frame alone.
    expect(count(html, ">bilan.pdf<")).toBe(1);
    // The context panel finds it by its call.
    expect(html).toContain('data-thread-item-id="e_a:0"');
  });

  it("is signed by no model, and is what the reply copies", () => {
    const html = draw(alone);
    expect(html).not.toContain("model.answeredBy");
    expect(html).not.toContain("Opus");
    // The user's message and the reply.
    expect(count(html, 'aria-label="common:btn.copy"')).toBe(2);
    expect(copied(alone)).toBe("<pre>Trois points **urgents**.</pre>");
  });

  it("leaves the assistant's own text its place, its signature and its share of the copy", () => {
    const mixed = [
      assistantEntry("e_a", [
        { type: "text", content: "Je demande à Digest." },
        continueCall("c_1", "digest"),
      ]),
      answer(),
      assistantEntry("e_b", "Et voici la suite."),
      turnEndEntry("e_end", OPUS),
    ];
    const html = draw(mixed);
    expect(count(html, SIGNATURE)).toBe(1);
    expectInOrder(html, ["Je demande à Digest.", FRAME, "Et voici la suite.", SIGNATURE]);
    expect(copied(mixed)).toBe(
      "<pre>Je demande à Digest.\n\nTrois points **urgents**.\n\nEt voici la suite.</pre>",
    );
  });

  it("stands beside another's, each under its own run's line, both counted", () => {
    const both = [
      assistantEntry("e_a", [continueCall("c_1", "digest"), continueCall("c_2", "@acme/veille")]),
      answer(),
      toolEntry("e_r2", [
        toolResponsePart(
          "c_2",
          runResponse(
            { id: "run_2", packageId: "@acme/veille" },
            { text: "Rien de neuf.", shown: true },
          ),
        ),
      ]),
      turnEndEntry("e_end", OPUS),
    ];
    const html = draw(both);
    expectInOrder(html, [
      'data-run-id="run_1"',
      `${FRAME}@acme/digest"`,
      "Trois points <strong>urgents</strong>.",
      'data-run-id="run_2"',
      `${FRAME}@acme/veille"`,
      "Rien de neuf.",
    ]);
    expect(disclosures(html)).toBe(2);
    expect(html).toContain("transcript.runs.finished:2");
    expect(html).not.toContain("model.answeredBy");
    expect(copied(both)).toBe("<pre>Trois points **urgents**.\n\nRien de neuf.</pre>");
  });

  it("stands beside a run the assistant reads, whose line stands alone", () => {
    const html = draw([
      assistantEntry("e_a", [continueCall("c_1", "digest"), runCall("c_2")]),
      answer(),
      toolEntry("e_r2", [
        toolResponsePart("c_2", { id: "run_2", status: "failed", packageId: "@acme/digest" }),
      ]),
      assistantEntry("e_b", "Le second a échoué."),
      turnEndEntry("e_end", OPUS),
    ]);
    expect(count(html, FRAME)).toBe(1);
    expect(html).toContain("transcript.runs.finished:2");
    expect(html).toContain("transcript.run.failures:1");
    expect(html.slice(html.indexOf('data-thread-item-id="e_a:1"'))).toContain("aria-expanded");
    expect(count(html, SIGNATURE)).toBe(1);
  });

  it("is the platform's to decide: without its word, the run's line stands alone", () => {
    const html = draw([
      assistantEntry("e_a", [continueCall("c_1", "digest")]),
      answer(false),
      assistantEntry("e_b", "Terminé."),
      turnEndEntry("e_end", OPUS),
    ]);
    expect(html).not.toContain(FRAME);
    expect(html).not.toContain("urgents");
    expect(html).toContain("transcript.run.ended");
    expect(count(html, SIGNATURE)).toBe(1);
  });

  it("is read past the note the platform ends a response with", () => {
    const { content, ...rest } = runResponse(digest, { text: "Tout est prêt.", shown: true });
    const note = { type: "text", text: "[turn budget: 2 min left]" };
    const html = draw([
      assistantEntry("e_a", [continueCall("c_1", "digest")]),
      toolEntry("e_r1", [toolResponsePart("c_1", { ...rest, content: [...content, note] })]),
      turnEndEntry("e_end", OPUS),
    ]);
    expect(count(html, FRAME)).toBe(1);
    expect(html).toContain("Tout est prêt.");
    expect(html).not.toContain("turn budget");
  });

  it("frames nothing it cannot read: the run's line stands alone, the reply keeps its signature", () => {
    const { content } = runResponse(digest, { text: "Tout est prêt.", shown: true });
    const cut = `${content[0]!.text.slice(0, -40)}…(truncated, 90000 bytes)`;
    const html = draw([
      assistantEntry("e_a", [continueCall("c_1", "digest")]),
      stepEntry("e_l", "run_launched", {
        tool_call_id: "c_1",
        runId: "run_1",
        spaceId: "spc_1",
        packageId: "@acme/digest",
      }),
      toolEntry("e_r1", [
        toolResponsePart("c_1", { content: [{ type: "text", text: cut }], shownToUser: true }),
      ]),
      turnEndEntry("e_end", OPUS),
    ]);
    expect(html).not.toContain(FRAME);
    expect(html).toContain('data-run-id="run_1"');
    expect(html).toContain(">@acme/digest<");
    expect(count(html, SIGNATURE)).toBe(1);
  });

  it("is drawn whole as it arrives, before the turn's end is stored", () => {
    const html = draw(alone.slice(0, 2), { running: true });
    expect(html).toContain("Trois points <strong>urgents</strong>.");
    expect(statusRegions(html)).toBe(1);
  });

  it("does not take the footer of the reply before it, which names its model", () => {
    const html = draw([
      assistantEntry("e_0", "Je vous préviens."),
      turnEndEntry("e_end0", OPUS),
      stepEntry("e_wake", "reprompt", { reason: "runs_ended" }),
      ...alone,
    ]);
    expect(count(html, SIGNATURE)).toBe(1);
    expect(html.indexOf(SIGNATURE)).toBeLessThan(html.indexOf(FRAME));
  });
});

describe("a run the reply continued", () => {
  const continued = (agent: string) =>
    assistantEntry("e_a", [toolCallPart("c_1", "continue_run", { agent, answer_to: "user" })]);

  it("is a run from its first chunk, called by the name the assistant gave", () => {
    const html = render([continued("digest")], { running: true });
    expect(html).toContain("run.starting");
    expect(html).toContain(">digest<");
    expect(html).not.toContain("tool.actions");
  });

  it("is called by its package once the run names it", () => {
    const html = render(
      [
        continued("digest"),
        stepEntry("e_l", "run_launched", {
          tool_call_id: "c_1",
          runId: "run_1",
          spaceId: "spc_1",
          packageId: "@acme/digest",
        }),
      ],
      { running: true },
    );
    expect(html).toContain("@acme/digest");
    expect(html).not.toContain(">digest<");
  });

  it("says a refusal and a failure as a launched run does", () => {
    const refusal = { code: "previous_run_not_finished", error: "The agent is still working." };
    const refused = render([
      continued("digest"),
      toolEntry("e_r", [toolResponsePart("c_1", refusal)]),
      turnEndEntry("e_end"),
    ]);
    expect(refused).toContain("run.launchFailed");
    expect(refused).toContain(">digest<");
    expect(refused).not.toContain("data-run-id=");

    const failed = render([
      continued("digest"),
      toolEntry("e_r", [
        toolResponsePart("c_1", { id: "run_1", status: "failed", packageId: "@acme/digest" }),
      ]),
      turnEndEntry("e_end"),
    ]);
    expect(failed).toContain('data-run-id="run_1"');
    expect(failed).toContain("common:status.failed");
  });
});

describe("a reply the assistant goes on from by itself", () => {
  const OPUS = { model_label: "Opus", connection_label: "Team key" };
  const HAIKU = { model_label: "Haiku", connection_label: "Team key" };
  const naming = testHost({
    t: (key, options) => (options?.cause ? `${key}:${options.cause}` : key),
  });
  const reply = (id: string, end: Record<string, unknown> = OPUS) => [
    assistantEntry(`e_${id}`, `Réponse ${id}.`),
    turnEndEntry(`e_end_${id}`, end),
  ];
  const wake = (data: Record<string, unknown>) => stepEntry("e_wake", "reprompt", data);
  const answered = wake({ reason: "proposal_answered" });
  const RESUMED = "thread.resumed:transcript.step.reprompt.proposal_answered";
  const draw = (entries: PublicTranscriptEntry[], running = false) =>
    render(entries, { running, chatHost: naming });
  /** Down the thread: why it goes on, the model that signs, that it works. */
  const said = (html: string) =>
    [...html.matchAll(/thread\.resumed:[^<]*|(?:Opus|Haiku) · Team key(?=<)|turn-status/g)].map(
      ([text]) => text,
    );

  it("says why in its row, from the first frame of the next one, which signs for both", () => {
    const [one, started, two] = [
      draw(reply("a")),
      draw([...reply("a"), answered], true),
      draw([...reply("a"), answered, ...reply("b")]),
    ];
    expect([one, started, two].map(said)).toEqual([
      ["Opus · Team key"],
      [RESUMED, "turn-status"],
      [RESUMED, "Opus · Team key"],
    ]);
    // A row each all along, at one height: nothing moves. The user's own message is copied too.
    expect([one, started, two].map(rows)).toEqual([1, 2, 2]);
    expect(count(two, 'aria-label="common:btn.copy"')).toBe(3);
  });

  it("names the agents whose end it goes on from", () => {
    const runs = [{ id: "run_1", name: "Rédacteur", status: "success" }];
    const html = draw([...reply("a"), wake({ reason: "runs_ended", runs }), ...reply("b")]);
    expect(said(html)[0]).toBe("thread.resumed:Rédacteur · common:status.success");
  });

  it("keeps its model when another one, or none, signs what follows", () => {
    const signed = (end: Record<string, unknown>) =>
      said(draw([...reply("a"), answered, ...reply("b", end)]));
    expect(signed(HAIKU)).toEqual([RESUMED, "Opus · Team key", "Haiku · Team key"]);
    expect(signed({})).toEqual([RESUMED, "Opus · Team key"]);
  });

  it("changes nothing when the person wrote between the two", () => {
    const html = draw([...reply("a"), userEntry("e_u", "merci"), ...reply("b")]);
    expect(said(html)).toEqual(["Opus · Team key", "Opus · Team key"]);
  });
});

describe("the way from a reply to its Trace", () => {
  /** Each button's attributes, in the order of the thread. */
  const buttons = (html: string) =>
    [...html.matchAll(/<button([^>]*)>(?:(?!<\/button>).)*context\.tabs\.trace<\/button>/gs)].map(
      ([, attributes]) => attributes!,
    );
  const reply = (turn: string) =>
    inTurn(turn, assistantEntry(`e_${turn}`, `Réponse ${turn}.`), turnEndEntry(`e_end_${turn}`));

  it("stands under each one, the reply the panel is open on said as current", () => {
    const entries = [
      ...reply("trn_1"),
      ...inTurn("trn_2", userEntry("e_2", "Et ?")),
      ...reply("trn_2"),
    ];
    const last = threadOf(entries).at(-1)!.id;
    const html = render(entries, { traced: last });
    expect(buttons(html).map((each) => each.includes('aria-current="true"'))).toEqual([
      false,
      true,
    ]);
  });

  it("is under no message that never became a reply, nor under one being written", () => {
    const refused: PendingTurn = {
      localId: "l1",
      parts: [{ type: "text", content: "x" }],
      after: "e_end_trn_1",
      userEntryId: null,
      refusal: { status: 429, code: "chat_capacity" },
    };
    expect(buttons(render(reply("trn_1"), { pending: [refused] }))).toHaveLength(1);
    expect(buttons(render([assistantEntry("e_a", "Voici.")], { running: true }))).toEqual([]);
  });
});

describe("a run's notice", () => {
  const notice = {
    runId: "run_late",
    spaceId: "spc_1",
    packageId: "@acme/writer",
    status: "success",
    files: [{ id: "file_report001", name: "report.html", size: 22_846 }],
  };

  it("words it in the reader's language, with its files and the run's page", () => {
    const html = render([
      assistantEntry("e_a", "Lancé."),
      turnEndEntry("e_end"),
      turnEndEntry("e_notice", { run_notice: notice }),
    ]);
    expect(html).toContain("turn.notice.run");
    expect(html).toContain("report.html");
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/writer/runs/run_late"');
    expect(html.indexOf("Lancé.")).toBeLessThan(html.indexOf("report.html"));
  });

  it("says nothing of files the run did not publish", () => {
    const html = render([turnEndEntry("e_notice", { run_notice: { ...notice, files: [] } })]);
    expect(html).toContain("turn.notice.run");
    expect(html).not.toContain("turn.notice.run.resume");
    expect(html).not.toContain("<ul");
  });
});

describe("a conversation whose agents go", () => {
  const LINE = "thread.awaitingAgents:2";
  const reply = [assistantEntry("e_1", "C'est lancé."), turnEndEntry("e_2")];
  const thread = { activeRuns: 2, composerBand: <i data-band="" /> };

  it("says what it waits for once no turn runs, the host's band on the composer all along", () => {
    const idle = render(reply, { thread });
    expect(idle).toContain(LINE);
    expect(idle).toContain("data-band");
    // The row of the reply to come, at its height.
    expect(rows(idle)).toBe(rows(render(reply)) + 1);
    const answering = render(reply, { thread, running: true });
    expect(answering).not.toContain(LINE);
    expect(answering).toContain("data-band");
    expect(render(reply)).not.toContain("thread.awaitingAgents");
  });

  it("promises a reader no answer: the wake gives them none", () => {
    const chatHost = { ...host, can: (permission: string) => permission !== "chat:write" };
    expect(render(reply, { thread, chatHost })).not.toContain(LINE);
  });
});
