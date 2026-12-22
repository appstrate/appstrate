// SPDX-License-Identifier: Apache-2.0

/**
 * The runs one assistant message launched, drawn under one header (`runs-together.tsx`): which
 * runs are gathered, what the header counts, and a run already drawn staying mounted when the
 * message launches another. The last one mounts for real (`plain-document.ts`): a static render
 * cannot tell a kept line from a new one.
 */

import { describe, expect, it } from "bun:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  blockIndexOfEntry,
  openBlocks,
  transcriptBlocks,
  transcriptItems,
  type TranscriptBlock,
} from "../src/transcript/transcript-rows.ts";
import type { LiveTranscriptMessage } from "../src/transcript/transcript-state.ts";
import {
  NestedRunHostContext,
  type NestedRunHost,
  type RunFacts,
} from "../src/transcript/nested-run-host.ts";
import type { NestedRunBlockProps } from "../src/transcript/nested-run.tsx";
import type { TranscriptSlots } from "../src/transcript/transcript-blocks.tsx";
import { TranscriptTextContext } from "../src/transcript/transcript-text.ts";
import { TranscriptBlocks } from "../src/transcript/transcript-view.tsx";
import { installPlainDocument } from "./plain-document.ts";

const t = (key: string, params?: Record<string, string | number>) =>
  params?.count === undefined ? key : `${key}:${Object.values(params).join("/")}`;

type Call = [id: string, name: string];
const run = (id: string): Call => [id, "start_run"];

/** An assistant message making `calls`, stored under `message`'s live key when it streamed. */
const launching = (id: string, calls: Call[], message?: string): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  ...(message ? { message } : {}),
  parts: calls.map(([callId, name]) => ({
    type: "tool_call",
    id: callId,
    name,
    arguments: { scope: "@acme", name: callId },
  })),
});

const answer = (id: string, callId: string, response: unknown, is_error = false) =>
  ({
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id: callId, response, is_error }],
  }) satisfies PublicTranscriptEntry;

const fold = (
  entries: PublicTranscriptEntry[],
  live: LiveTranscriptMessage[] = [],
  running = true,
) => transcriptBlocks(transcriptItems(entries, live, { running }), { fold: true });

const shape = (blocks: TranscriptBlock[]) =>
  blocks.map((block) =>
    block.kind === "runs" || block.kind === "activity"
      ? `${block.kind}(${block.items.map((item) => (item.kind === "tool" ? item.callId : item.id)).join(" ")})`
      : block.kind,
  );

const facts = (status: RunFacts["status"]): RunFacts => ({
  status,
  name: null,
  duration: null,
  toolCalls: null,
  subRuns: null,
});

const host = (runs: Record<string, RunFacts["status"]> = {}): NestedRunHost => ({
  orgId: "org_1",
  spaceId: "spc_1",
  readPage: async () => ({ data: [], hasMore: false }),
  runs: new Map(Object.entries(runs).map(([id, status]) => [id, facts(status)])),
});

function tree(
  blocks: TranscriptBlock[],
  {
    on = host(),
    slots,
    running = true,
  }: { on?: NestedRunHost; slots?: TranscriptSlots; running?: boolean } = {},
) {
  return (
    <TranscriptTextContext value={{ t, locale: "en" }}>
      <NestedRunHostContext value={on}>
        <TranscriptBlocks
          blocks={blocks}
          open={{}}
          onOpenChange={() => {}}
          running={running}
          slots={slots}
        />
      </NestedRunHostContext>
    </TranscriptTextContext>
  );
}

const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("the runs a message launched", () => {
  it("are one block, whatever the message did between them", () => {
    const blocks = fold([
      launching("1", [["s0", "search"], run("a"), ["s1", "search"], run("b"), ["s2", "search"]]),
    ]);
    expect(shape(blocks)).toEqual(["activity(s0)", "runs(a b)", "activity(s1 s2)"]);
  });

  it("stay apart from those of another message: launched one after the other", () => {
    const blocks = fold([launching("1", [run("a")]), launching("2", [run("b")])]);
    expect(shape(blocks)).toEqual(["runs(a)", "runs(b)"]);
    expect(renderToStaticMarkup(tree(blocks))).not.toContain("transcript.runs.");
  });

  it("are the same block while the message streams and once it is stored", () => {
    const live: LiveTranscriptMessage = {
      turn_id: "trn_1",
      message: "m_1",
      seq: 1,
      parts: [
        { index: 0, type: "tool_call", id: "a", name: "start_run", content: "{}" },
        { index: 1, type: "tool_call", id: "b", name: "start_run", content: "{" },
      ],
    };
    const streaming = fold([], [live]);
    const stored = fold([launching("1", [run("a"), run("b")], "m_1")]);
    expect(shape(streaming)).toEqual(["runs(a b)"]);
    expect(shape(stored)).toEqual(["runs(a b)"]);
    expect(streaming[0]!.id).toBe(stored[0]!.id);
    // The virtualised list keys its rows by this id: a second run must not make a new row.
    expect(fold([launching("1", [run("a")])])[0]!.id).toBe(stored[0]!.id);
  });

  it("are found by the entry a link names", () => {
    const blocks = fold([
      launching("1", [["s0", "search"], run("a"), run("b")]),
      answer("2", "b", { id: "run_b", status: "success" }),
    ]);
    expect(blockIndexOfEntry(blocks, "2")).toBe(1);
  });

  it("fold what their message did after them while the transcript waits on one of them", () => {
    const following = { open: {}, running: true, autoOpen: true };
    const message = launching("1", [run("a"), ["s", "search"], run("b")]);
    const searched = answer("2", "s", { results: [] });
    const launched = answer("3", "a", { id: "run_a", status: "pending" });
    const waiting = fold([message, searched, launched]);
    expect(shape(waiting)).toEqual(["runs(a b)", "activity(s)"]);
    expect([...openBlocks(waiting, following)]).toEqual([]);
    const answered = fold([message, searched, launched, answer("4", "b", { id: "run_b" })]);
    expect([...openBlocks(answered, following)]).toEqual([answered[1]!.id]);
  });

  it("are left one line each by a filter or a search", () => {
    const items = transcriptItems([launching("1", [run("a"), run("b")])], [], { running: true });
    expect(transcriptBlocks(items, { fold: false }).map((block) => block.kind)).toEqual([
      "tool",
      "tool",
    ]);
  });
});

describe("their header", () => {
  const three = [
    launching("1", [run("a"), run("b"), run("c")]),
    answer("2", "a", { id: "run_a", status: "pending" }),
    answer("3", "b", { id: "run_b", status: "pending" }),
    answer("4", "c", { id: "run_c", status: "pending" }),
  ];

  it("says how many went together and how many are over, off the facts of the lines", () => {
    const html = renderToStaticMarkup(
      tree(fold(three), { on: host({ run_a: "success", run_b: "running", run_c: "cancelled" }) }),
    );
    expect(text(html)).toContain("transcript.runs.together:3 transcript.runs.finished:2/3");
    expect(html).not.toContain("transcript.run.failures");
    expect(html).toMatch(/role="group" aria-labelledby="([^"]+)".*id="\1"/);
  });

  it("counts a run that failed, timed out or never started among the finished, and says it", () => {
    const refused = [...three.slice(0, 3), answer("4", "c", "409", true)];
    const html = renderToStaticMarkup(
      tree(fold(refused), { on: host({ run_a: "timeout", run_b: "success" }) }),
    );
    expect(text(html)).toContain("transcript.runs.finished:3/3 transcript.run.failures:2");
    expect(html).toContain("run.launchFailed");
  });

  it("is absent of a lone run", () => {
    const html = renderToStaticMarkup(
      tree(fold(three.slice(1, 2).concat(launching("1", [run("a")])))),
    );
    expect(html).not.toContain("transcript.runs.");
    expect(html).not.toContain('role="group"');
  });

  it("says nothing of how many are over while one is not known to be, its line leaving it unsaid", () => {
    const drawn = (runs: Record<string, RunFacts["status"]>) =>
      text(renderToStaticMarkup(tree(fold(three, [], false), { on: host(runs), running: false })));
    // Three stored `pending`, over or not: no row tells.
    expect(drawn({})).not.toContain("transcript.runs.finished");
    expect(drawn({ run_a: "success", run_b: "success" })).not.toContain("transcript.runs.finished");
    // A failure that is known is said still.
    expect(drawn({ run_a: "failed" })).toContain(
      "transcript.runs.together:3 transcript.run.failures:1",
    );
    expect(drawn({ run_a: "success", run_b: "success", run_c: "running" })).toContain(
      "transcript.runs.finished:2/3",
    );
  });

  it("counts a call still running as not over, one cut before its answer as over, no failure", () => {
    const going = renderToStaticMarkup(
      tree(fold(three.slice(0, 2)), { on: host({ run_a: "success" }) }),
    );
    expect(text(going)).toContain("transcript.runs.finished:1/3");
    const cut = renderToStaticMarkup(
      tree(fold(three.slice(0, 2), [], false), { on: host({ run_a: "success" }), running: false }),
    );
    expect(text(cut)).toContain("transcript.runs.finished:3/3");
    expect(cut).not.toContain("transcript.run.failures");
    expect(cut).toContain("run.launchInterrupted");
    expect(cut).not.toContain("run.starting");
  });

  it("names them as the page does: a conversation's agents, a run's runs", () => {
    const named = (runsAs?: "runs") =>
      renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en", runsAs }}>
          <TranscriptBlocks blocks={fold(three)} open={{}} onOpenChange={() => {}} running={true} />
        </TranscriptTextContext>,
      );
    expect(named()).toContain("transcript.runs.together:3");
    expect(named("runs")).toContain("transcript.runs.togetherAsRuns:3");
  });

  it("gives the transcript's wait to one run, the last whose call still runs, whatever follows it", () => {
    const waitedOn = (entries: PublicTranscriptEntry[], running = true) => {
      const waited: string[] = [];
      const slots: TranscriptSlots = {
        run: ({ item }, waits) => {
          if (waits) waited.push(item.callId);
          return null;
        },
        activity: (block, waits) => {
          if (waits) waited.push(`activity ${block.items.length}`);
          return {};
        },
      };
      renderToStaticMarkup(tree(fold(entries, [], running), { slots, running }));
      return waited;
    };
    const one = three.slice(0, 2);
    expect(waitedOn(one)).toEqual(["c"]);
    expect(waitedOn(one, false)).toEqual([]);
    const between = launching("1", [run("a"), ["s", "search"], run("b")]);
    const searched = answer("3", "s", { results: [] });
    expect(waitedOn([between, three[1]!, searched])).toEqual(["b"]);
    // Both answered: it is on what it did last.
    expect(waitedOn([between, three[1]!, three[2]!, searched])).toEqual(["activity 1"]);
    expect(waitedOn([...one, launching("5", [["s", "search"]])])).toEqual(["activity 1"]);
  });
});

describe("a run already drawn", () => {
  const container = installPlainDocument();

  it("stays mounted when its message launches another, then when the message is stored", () => {
    const moves: string[] = [];
    function Probe({ item }: NestedRunBlockProps) {
      const { callId } = item;
      React.useEffect(() => {
        moves.push(`+${callId}`);
        return () => void moves.push(`-${callId}`);
      }, [callId]);
      return null;
    }
    const slots: TranscriptSlots = { run: (props) => <Probe {...props} /> };
    const root = createRoot(container());
    const draw = (blocks: TranscriptBlock[]) => act(() => root.render(tree(blocks, { slots })));
    const live = (...calls: string[]): LiveTranscriptMessage => ({
      turn_id: "trn_1",
      message: "m_1",
      seq: calls.length,
      parts: calls.map((id, index) => ({
        index,
        type: "tool_call",
        id,
        name: "start_run",
        content: "{}",
      })),
    });
    draw(fold([], [live("a")]));
    draw(fold([], [live("a", "b")]));
    draw(fold([launching("1", [run("a"), run("b"), run("c")], "m_1")]));
    expect(moves).toEqual(["+a", "+b", "+c"]);
    act(() => root.unmount());
  });
});
