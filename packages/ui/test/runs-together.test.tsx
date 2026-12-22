// SPDX-License-Identifier: Apache-2.0

/**
 * The runs one assistant message launched, drawn under one header (`runs-together.tsx`): which
 * runs are gathered, what the header counts, and a run already drawn staying mounted when the
 * message launches another. The last one mounts for real, over the few DOM calls React makes to
 * lay plain elements out: a static render cannot tell a kept line from a new one.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  blockIndexOfEntry,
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

  it("measures its own line, its counts together after the title so they go under it as one", () => {
    const html = renderToStaticMarkup(
      tree(fold(three), { on: host({ run_a: "failed", run_b: "running", run_c: "success" }) }),
    );
    expect(html).toMatch(/role="group"[^>]*><div class="@container\/run">/);
    expect(html).toMatch(
      /@max-xl\/run:flex-wrap[^>]*><span id=[^>]*>transcript\.runs\.together:3<\/span><span[^>]*><span>transcript\.runs\.finished:2\/3<\/span><span[^>]*><span aria-hidden/,
    );
  });

  it("is absent of a lone run", () => {
    const html = renderToStaticMarkup(
      tree(fold(three.slice(1, 2).concat(launching("1", [run("a")])))),
    );
    expect(html).not.toContain("transcript.runs.");
    expect(html).not.toContain('role="group"');
  });

  it("gives the transcript's wait to one run, the first whose call still runs", () => {
    const waited: string[] = [];
    const slots: TranscriptSlots = {
      run: ({ item }, waitedOn) => {
        if (waitedOn) waited.push(item.callId);
        return null;
      },
    };
    const one = [three[0]!, three[1]!];
    renderToStaticMarkup(tree(fold(one), { slots }));
    expect(waited).toEqual(["b"]);
    waited.length = 0;
    // Another block follows: the transcript is on that one.
    renderToStaticMarkup(tree(fold([...one, launching("5", [["s", "search"]])]), { slots }));
    expect(waited).toEqual([]);
  });
});

/** The DOM React needs to lay out plain elements; no layout, no events. */
function plainDocument() {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  };
  const node = (nodeType: number, nodeName: string): Record<string, unknown> => {
    const children: unknown[] = [];
    const drop = (child: unknown) => {
      const at = children.indexOf(child);
      if (at >= 0) children.splice(at, 1);
    };
    return {
      nodeType,
      nodeName,
      tagName: nodeName,
      namespaceURI: "http://www.w3.org/1999/xhtml",
      ownerDocument: doc,
      style: {},
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      appendChild(child: unknown) {
        drop(child);
        children.push(child);
        return child;
      },
      insertBefore(child: unknown, before: unknown) {
        drop(child);
        children.splice(children.indexOf(before), 0, child);
        return child;
      },
      removeChild(child: unknown) {
        drop(child);
        return child;
      },
    };
  };
  doc.createElement = (name: string) => node(1, name.toUpperCase());
  doc.createElementNS = (_: string, name: string) => node(1, name);
  doc.createTextNode = () => node(3, "#text");
  doc.documentElement = doc.body = node(1, "BODY");
  return doc as { createElement: (name: string) => HTMLElement };
}

describe("a run already drawn", () => {
  const globals = globalThis as {
    window?: unknown;
    document?: unknown;
    IS_REACT_ACT_ENVIRONMENT?: boolean;
  };
  const saved = {
    window: globals.window,
    document: globals.document,
    act: globals.IS_REACT_ACT_ENVIRONMENT,
  };
  const doc = plainDocument();
  beforeAll(() => {
    globals.window = { HTMLIFrameElement: class {}, document: doc };
    globals.document = doc;
    globals.IS_REACT_ACT_ENVIRONMENT = true;
  });
  afterAll(() => {
    if (saved.window === undefined) delete globals.window;
    else globals.window = saved.window;
    if (saved.document === undefined) delete globals.document;
    else globals.document = saved.document;
    globals.IS_REACT_ACT_ENVIRONMENT = saved.act;
  });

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
    const root = createRoot(doc.createElement("div"));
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
