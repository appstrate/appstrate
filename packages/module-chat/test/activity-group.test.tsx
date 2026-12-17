// SPDX-License-Identifier: Apache-2.0

/**
 * An activity group's shape over a turn: what it keeps in view whatever its fold (the breakout: a
 * connect card, a launched run) holds one place in the tree from the first chunk to the settled
 * turn, so it never remounts. The group renders as a function inside the real assistant-ui runtime,
 * and the element tree it returns is inspected.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { ThreadPrimitive } from "@assistant-ui/react";
import { Collapsible } from "@appstrate/ui/components/collapsible";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { ActivityGroup } from "../src/ui/activity-group.tsx";
import { setActivityAutoOpenEnabled } from "../src/ui/activity-auto-open-store.ts";
import { ActivityModeContext, type ActivityMode } from "../src/ui/activity-mode.ts";
import { ThinkingStatus } from "../src/ui/reasoning.tsx";
import { testHost } from "./test-host.ts";
import {
  ThreadRuntime,
  assistantEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
  type AssistantPartFixture,
  type ToolResponseFixture,
} from "./thread-fixture.tsx";

/** One piece of the reply: a part of the model's message, with the response to it once landed. */
interface Piece {
  part: AssistantPartFixture;
  response?: ToolResponseFixture;
}

/** The turn still runs (`streaming`), or its `turn_end` closed it (`ready`). */
type Status = "streaming" | "ready";

/** The thread of one turn: the user's message, then the model's `pieces`, in order. */
function turnEntries(pieces: readonly Piece[], status: Status): PublicTranscriptEntry[] {
  const entries: PublicTranscriptEntry[] = [userEntry("e_user", "Bonjour")];
  pieces.forEach(({ part, response }, i) => {
    entries.push(assistantEntry(`e_a${i}`, [part]));
    if (response) entries.push(toolEntry(`e_t${i}`, [response]));
  });
  if (status === "ready") entries.push(turnEndEntry("e_end"));
  return entries;
}

const lookup = (id: string, done: boolean): Piece => ({
  part: toolCallPart(id, "search", { query: id }),
  ...(done ? { response: toolResponsePart(id, { results: [] }) } : {}),
});

const answer: Piece = { part: { type: "text", content: "Voilà." } };

/** What the group keeps in view: the same element in every render. */
const BREAKOUT = <i data-breakout />;

/** The element tree `ActivityGroup` returns for the group of `indices`. */
function groupTree(
  pieces: readonly Piece[],
  status: Status,
  indices: number[],
  { elapsedMs = 0 }: { elapsedMs?: number } = {},
): ReactElement<{ children: ReactNode[] }> {
  let tree: ReactNode = null;
  function Probe() {
    tree = ActivityGroup({ indices, stored: new Map(), children: BREAKOUT });
    return null;
  }
  const running = status === "streaming";
  const messages = threadOf(turnEntries(pieces, status), { running });
  function Turn() {
    return (
      <ThreadRuntime messages={messages} isRunning={running}>
        <ThreadPrimitive.Messages
          components={{ UserMessage: () => null, AssistantMessage: Probe }}
        />
      </ThreadRuntime>
    );
  }
  // The turn's clock counts from the messages' creation (`new Date()`) to `Date.now()`: shifting
  // the latter is the time the turn has run.
  const realNow = Date.now;
  Date.now = () => realNow() + elapsedMs;
  try {
    renderToString(
      <ChatHostProvider value={testHost()}>
        <Turn />
      </ChatHostProvider>,
    );
  } finally {
    Date.now = realNow;
  }
  if (!isValidElement<{ children: ReactNode[] }>(tree)) throw new Error("no group rendered");
  return tree;
}

/** The root's two children: the line, then the breakout. */
function slots(tree: ReactElement<{ children: ReactNode[] }>) {
  const [line, breakout] = tree.props.children as [
    ReactElement<{ lead?: ReactNode; children?: ReactNode }>,
    ReactElement<{ value: ActivityMode; children: ReactNode }>,
  ];
  return { line, breakout };
}

describe("an activity group's tree over a turn", () => {
  const running = groupTree([lookup("s1", false)], "streaming", [0]);
  const settled = groupTree([lookup("s1", true), answer], "ready", [0]);
  const joined = groupTree([lookup("s1", true), lookup("s2", false)], "streaming", [0, 1]);

  it("keeps one root and the breakout in one place, from the first chunk to the settled turn", () => {
    for (const tree of [running, settled, joined]) {
      expect(tree.type).toBe("div");
      expect(tree.props.children).toHaveLength(2);
      const { breakout } = slots(tree);
      expect(breakout.type).toBe(ActivityModeContext);
      expect(breakout.props.value.mode).toBe("breakout");
      expect(breakout.props.children).toBe(BREAKOUT);
    }
  });

  const html = (line: ReactNode) =>
    renderToStaticMarkup(<ChatHostProvider value={testHost()}>{line}</ChatHostProvider>);

  it("makes a lone call a disclosure for its whole life, the spark leading while it runs", () => {
    const live = slots(running).line;
    const done = slots(settled).line;
    expect(live.type).toBe(Collapsible);
    expect(done.type).toBe(Collapsible);
    const liveLine = (live.props.children as ReactNode[])[0] as ReactElement<{ lead?: ReactNode }>;
    const doneLine = (done.props.children as ReactNode[])[0] as ReactElement<{ lead?: ReactNode }>;
    expect(isValidElement(liveLine.props.lead) && liveLine.props.lead.type).toBe(ThinkingStatus);
    expect(doneLine.props.lead).toBeNull();
    // Folded by default, whatever its stage.
    expect(html(live)).toContain('aria-expanded="false"');
    expect(html(done)).toContain('aria-expanded="false"');
  });

  it("is open while it runs, folded once the turn moves past it, when the reader follows the turn's activity", () => {
    setActivityAutoOpenEnabled(true);
    try {
      const live = slots(groupTree([lookup("s1", false)], "streaming", [0])).line;
      const done = slots(groupTree([lookup("s1", true), answer], "ready", [0])).line;
      expect(html(live)).toContain('aria-expanded="true"');
      expect(html(done)).toContain('aria-expanded="false"');
    } finally {
      setActivityAutoOpenEnabled(false);
    }
  });

  it("opens a running group of reasoning alone that will say more, and folds it once settled", () => {
    const thinking: Piece = { part: { type: "reasoning", content: "Je cherche.\nPuis je lis." } };
    setActivityAutoOpenEnabled(true);
    try {
      const live = slots(groupTree([thinking], "streaming", [0])).line;
      expect(live.type).toBe(Collapsible);
      expect(html(live)).toContain('aria-expanded="true"');
      const done = slots(groupTree([thinking, answer], "ready", [0])).line;
      expect(html(done)).toContain('aria-expanded="false"');
    } finally {
      setActivityAutoOpenEnabled(false);
    }
  });

  it("counts a settled lone call in its header (the count word, not the call), with no lead icon", () => {
    const markup = html(slots(settled).line);
    expect(markup).toContain("tool.actions.done");
    // No lead slot once settled: the label starts on the column's edge, no brain, eye or list icon.
    expect(markup).not.toContain("size-4 shrink-0");
    expect(markup).not.toContain("lucide-brain");
    expect(markup).not.toContain("lucide-eye");
    expect(markup).not.toContain("lucide-list-tree");
  });

  it("stays a disclosure when a second step joins, the breakout still in its place", () => {
    expect(slots(joined).line.type).toBe(Collapsible);
  });

  it("says a failed lone call by its failure count alone, no cross or message in its line", () => {
    const failed = groupTree(
      [
        {
          part: toolCallPart("s1", "search", { query: "s1" }),
          response: toolResponsePart("s1", "Recherche impossible", { is_error: true }),
        },
        answer,
      ],
      "ready",
      [0],
    );
    const { line } = slots(failed);
    expect(line.type).toBe(Collapsible);
    const markup = html(line);
    // In words on the group's line: the cross is for the failed step inside.
    expect(markup).not.toContain("lucide-x");
    expect(markup).toContain("tool.reads.failed");
    expect(markup).not.toContain("Recherche impossible");
    expect(markup).toContain('aria-expanded="false"');
  });

  it("keeps the spark and the turn's clock, aria-hidden, on a lone call whose result came in mid-turn", () => {
    const { line } = slots(groupTree([lookup("s1", true)], "streaming", [0], { elapsedMs: 5000 }));
    expect(line.type).toBe(Collapsible);
    const head = (line.props.children as ReactNode[])[0] as ReactElement<{ lead?: ReactNode }>;
    expect(isValidElement(head.props.lead) && head.props.lead.type).toBe(ThinkingStatus);
    const markup = html(line);
    expect(markup).toMatch(/<span aria-hidden="true"[^>]*>5\s?s/);
    expect(markup).toContain("shimmer-text");
  });

  it("draws no clock on a settled group", () => {
    const { line } = slots(
      groupTree([lookup("s1", true), answer], "ready", [0], { elapsedMs: 5000 }),
    );
    const markup = html(line);
    expect(markup).not.toContain('aria-hidden="true" class="shrink-0 tabular-nums"');
    expect(markup).not.toMatch(/>5\s?s</);
  });
});
