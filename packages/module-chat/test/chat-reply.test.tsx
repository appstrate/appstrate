// SPDX-License-Identifier: Apache-2.0

/**
 * An assistant reply through the whole `Thread`, as the chat page mounts it: drawn by the shared
 * transcript renderer (activities, step groups, nested runs, by the Journal's rule) inside
 * assistant-ui's message, with what the chat adds through its slots. SSR only: the runtime
 * derives every message status during render, and an activity is folded until its reader opens
 * it, a click this DOM-less harness cannot drive (the context panel's reveal opens it instead).
 */

import { afterEach, describe, expect, it } from "bun:test";
import type * as React from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { LiveTranscriptMessage } from "@appstrate/ui/transcript/state";

import {
  ChatHostProvider,
  ChatTransportProvider,
  type ChatHost,
} from "../src/ui/runtime-context.ts";
import { Thread } from "../src/ui/thread.tsx";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { forgetRevealedToolCalls, revealThreadItem } from "../src/ui/reveal-tool-call.ts";
import { setActivityAutoOpenEnabled } from "@appstrate/ui/transcript/activity-auto-open";
import { transportOf } from "./fake-request.ts";
import { testHost } from "./test-host.ts";
import {
  ThreadRuntime,
  assistantEntry,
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
    chatHost = host,
    thread,
  }: {
    running?: boolean;
    live?: LiveTranscriptMessage[];
    chatHost?: ChatHost;
    thread?: Partial<React.ComponentProps<typeof Thread>>;
  } = {},
) {
  const messages = threadOf([userEntry("e_user", "Bonjour"), ...entries], { running, live });
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={chatHost}>
        <ChatTransportProvider value={transport}>
          <ThreadRuntime messages={messages} isRunning={running}>
            <Thread messageQueue={createMessageQueue()} {...thread} />
          </ThreadRuntime>
        </ChatTransportProvider>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

const count = (html: string, needle: string) => html.split(needle).length - 1;
const statusRegions = (html: string) => count(html, 'data-testid="chat-thinking-status"');
const disclosures = (html: string) => count(html, "aria-expanded=");

const search = (id: string) => toolCallPart(id, "search", { query: "x" }, { lookup: true });
const answered = (id: string, response: unknown = { results: [] }) =>
  toolEntry(`e_r_${id}`, [toolResponsePart(id, response, { duration_ms: 5 })]);
const runCall = (id: string, args: Record<string, unknown> = { scope: "@acme", name: "digest" }) =>
  toolCallPart(id, "start_run", args);

const globals = globalThis as { document?: unknown; CSS?: unknown };
afterEach(() => {
  forgetRevealedToolCalls(["c1"]);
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

  it("opens the activity holding a call the context panel reveals, each call a button opening it", () => {
    globals.document = {
      querySelector: (selector: string) =>
        selector === "[data-chat-thread]" ? { querySelector: () => null } : null,
    };
    globals.CSS = { escape: (value: string) => value };
    revealThreadItem({ kind: "call", id: "c1" });
    const html = render(settled);
    expect(html).toContain('aria-expanded="true"');
    expect(count(html, "data-tool-call-id=")).toBe(2);
    // A call's line is no disclosure: its detail is the context panel's.
    const line = html.match(/data-tool-call-id="c1"[^>]*>.*?<button([^>]*)>/s)?.[1] ?? "";
    expect(line).not.toContain("aria-expanded");
  });

  it("folds consecutive system steps into one group, and shows a warning on its own", () => {
    const html = render([
      stepEntry("e_s1", "retry", { message: "un" }),
      stepEntry("e_s2", "retry", { message: "deux" }),
      stepEntry("e_s3", "warning", { message: "attention" }, "warn"),
      assistantEntry("e_a", "fin"),
      turnEndEntry("e_end"),
    ]);
    expect(html).toContain("transcript.steps:2");
    expect(html).toContain("attention");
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

describe("a running reply", () => {
  it("holds the turn's status on a loading line while nothing else shows it", () => {
    const html = render([], { running: true });
    expect(statusRegions(html)).toBe(1);
    expect(html).toContain("reasoning.running");
  });

  it("moves the status to the activity the turn is on, open for a reader who follows it", () => {
    setActivityAutoOpenEnabled(true);
    const html = render([assistantEntry("e_a", [search("c1")])], { running: true });
    expect(statusRegions(html)).toBe(1);
    expect(html).toContain('aria-expanded="true"');
    expect(count(html, "data-tool-call-id=")).toBe(1);
  });

  it("draws the reasoning being written as the activity's step in progress", () => {
    const live: LiveTranscriptMessage[] = [
      {
        turn_id: "trn_1",
        message: "m_live",
        seq: 1,
        parts: [{ index: 0, type: "reasoning", content: "**Lire le fichier.**\nPuis" }],
      },
    ];
    const html = render([], { running: true, live });
    expect(statusRegions(html)).toBe(1);
    expect(html).toContain("Lire le fichier.");
    expect(html).not.toContain("reasoning.running");
  });

  it("counts the calls being written on the turn's one line, naming none", () => {
    const live: LiveTranscriptMessage[] = [
      {
        turn_id: "trn_1",
        message: "m_live",
        seq: 1,
        parts: ["c1", "c2"].map((id, index) => ({
          index,
          type: "tool_call" as const,
          id,
          name: "acme_gmail__api_call",
          content: '{"target":',
        })),
      },
    ];
    const html = render([], { running: true, live });
    expect(statusRegions(html)).toBe(1);
    expect(html).toContain("tool.preparing:2");
    expect(html).not.toContain("acme_gmail__api_call");
    expect(disclosures(html)).toBe(disclosures(render([], { running: true })));
  });
});

describe("a run the reply launched", () => {
  it("is its own block, outside any activity, starting until its call answers", () => {
    const html = render([assistantEntry("e_a", [runCall("c_run")])], { running: true });
    // The turn waits on it: the status region is its header's, no loading line.
    expect(statusRegions(html)).toBe(1);
    expect(html).not.toContain("reasoning.running");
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

  it("stands with those its message launched too, the turn's status on one of them", () => {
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
    expect(statusRegions(html)).toBe(1);
    expect(html).not.toContain("reasoning.running");
    // The context panel finds each of them.
    for (const id of ["c_1", "c_2", "c_3"]) expect(html).toContain(`data-tool-call-id="${id}"`);
  });

  it("holds the turn's status while its call runs, whatever its message did before it", () => {
    const answeredRun = toolEntry("e_r", [
      toolResponsePart("c_1", { id: "run_1", status: "success", packageId: "@acme/digest" }),
    ]);
    const text = { type: "text" as const, content: "Je lance la suite." };
    for (const between of [text, search("c1")]) {
      const html = render(
        [
          assistantEntry("e_a", [runCall("c_1"), between, runCall("c_2")]),
          answeredRun,
          ...(between === text ? [] : [answered("c1")]),
        ],
        { running: true },
      );
      expect(statusRegions(html)).toBe(1);
      expect(html).not.toContain("reasoning.running");
      const line = html.slice(html.indexOf('data-tool-call-id="c_2"'));
      expect(statusRegions(line)).toBe(1);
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

describe("the footer of replies in a row", () => {
  const OPUS = { model_label: "Opus", connection_label: "Team key" };
  const reply = (id: string, model?: Record<string, unknown>) => [
    assistantEntry(`e_${id}`, `Réponse ${id}.`),
    turnEndEntry(`e_end_${id}`, model),
  ];
  const wake = (id: string) => stepEntry(`e_wake_${id}`, "reprompt", { reason: "runs_ended" });
  const named = (html: string) => count(html, 'class="sr-only">model.answeredBy');

  it("is the last one's only while the model stays the same", () => {
    const html = render([...reply("a", OPUS), wake("b"), ...reply("b", OPUS)]);
    expect(named(html)).toBe(1);
    expect(html.lastIndexOf("model.answeredBy")).toBeGreaterThan(html.indexOf("Réponse b."));
    // The user's own message and the last reply.
    expect(count(html, 'aria-label="common:btn.copy"')).toBe(2);
    expect(count(html, "py-2 pb-0")).toBe(1);
  });

  it("stays where the model or its connection changes", () => {
    for (const other of [
      { ...OPUS, model_label: "Sonnet" },
      { ...OPUS, connection_label: "Other key" },
    ]) {
      const html = render([...reply("a", OPUS), wake("b"), ...reply("b", other)]);
      expect(named(html)).toBe(2);
      expect(html).not.toContain("pb-0");
    }
  });

  it("stays above a user's message", () => {
    const html = render([...reply("a", OPUS), userEntry("e_u2", "Et ?"), ...reply("b", OPUS)]);
    expect(named(html)).toBe(2);
    expect(html).not.toContain("pb-0");
  });

  it("leaves as the next turn starts, before that turn names its model", () => {
    const html = render([...reply("a", OPUS), wake("b")], { running: true });
    expect(html).not.toContain("model.answeredBy");
    expect(count(html, "py-2 pb-0")).toBe(1);
  });

  it("stays above a notice naming no model, and a failed turn keeps its alert without it", () => {
    const notice = render([
      ...reply("a", OPUS),
      turnEndEntry("e_n", {
        run_notice: {
          runId: "run_late",
          spaceId: "spc_1",
          packageId: null,
          status: "success",
          files: [],
        },
      }),
    ]);
    expect(named(notice)).toBe(1);
    const failed = render([
      ...reply("a", { ...OPUS, finish_reason: "error", error_category: "rate_limited" }),
      wake("b"),
      ...reply("b", OPUS),
    ]);
    expect(failed).toContain("turn.error.rateLimited");
    expect(failed).not.toContain("model.failedWith");
    expect(named(failed)).toBe(1);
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
