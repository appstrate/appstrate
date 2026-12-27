// SPDX-License-Identifier: Apache-2.0

/**
 * What a reply reads of the runs it launched, joined to what it draws: each run's row, the
 * transcript of an open one, the tree of the runs below it. Mounted for real over a fake API: a
 * static render runs none of these reads.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ThreadPrimitive } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { setActivityAutoOpenEnabled } from "@appstrate/ui/transcript/activity-auto-open";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { ChatReply } from "../src/ui/chat-reply.tsx";
import {
  ChatHostProvider,
  ChatTransportProvider,
  type ChatRequest,
} from "../src/ui/runtime-context.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";
import { testHost } from "./test-host.ts";
import {
  assistantEntry,
  runResponse,
  stepEntry,
  threadOf,
  ThreadRuntime,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
} from "./thread-fixture.tsx";

const container = installPlainDocument();

const realFetch = globalThis.fetch;
let unmount = () => {};
beforeEach(() => {
  // The transcript's stream stays open, silent.
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
});
afterEach(() => {
  unmount();
  unmount = () => {};
  globalThis.fetch = realFetch;
  setActivityAutoOpenEnabled(false);
});

const host = testHost({
  t: (key, params) => (params?.count === undefined ? key : `${key}:${params.count}`),
});

const launch = (callId: string, name: string) =>
  toolCallPart(callId, "start_run", { scope: "@acme", name });
const launched = (callId: string, id: string) =>
  toolEntry(`e_${callId}`, [toolResponsePart(callId, { id, status: "pending" })]);

/** The runs' API: rows by id, the transcript of `run_1`, the runs below it. */
function api(rows: Record<string, object>, transcript: PublicTranscriptEntry[], below: object[]) {
  return requestAnswering((path) => {
    const { pathname, searchParams } = new URL(path, "http://test.invalid");
    if (pathname === "/api/runs/run_1/transcript") {
      return Response.json({ data: transcript, hasMore: false });
    }
    if (pathname === "/api/orgs/org_1/runs") {
      const ids = searchParams.get("id")?.split(",");
      const data = ids ? ids.flatMap((id) => rows[id] ?? []) : below;
      return Response.json({ data, hasMore: false });
    }
    return Response.json({ data: [], hasMore: false });
  });
}

/** Mounts the reply `entries` make, its turn running; returns where it is drawn, and draws it anew. */
function mountAt(entries: readonly PublicTranscriptEntry[], request: ChatRequest) {
  const at = container();
  const root = createRoot(at);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const transport = transportOver(request, "spc_1", () => ({
    "X-Org-Id": "org_1",
    "X-Space-Id": "spc_1",
  }));
  const draw = (drawn: readonly PublicTranscriptEntry[], running: boolean) =>
    root.render(
      <QueryClientProvider client={client}>
        <ChatHostProvider value={host}>
          <ChatTransportProvider value={transport}>
            <TranscriptTextContext value={{ t: host.t, locale: "en" }}>
              <ThreadRuntime messages={threadOf(drawn, { running })} isRunning={running}>
                <ThreadPrimitive.Messages
                  components={{ UserMessage: () => null, AssistantMessage: ChatReply }}
                />
              </ThreadRuntime>
            </TranscriptTextContext>
          </ChatTransportProvider>
        </ChatHostProvider>
      </QueryClientProvider>,
    );
  act(() => draw(entries, true));
  unmount = () => act(() => root.unmount());
  return {
    at,
    redraw: (next: readonly PublicTranscriptEntry[], running: boolean) =>
      act(() => draw(next, running)),
  };
}

/** {@link mountAt}, for its text alone. */
function mount(entries: readonly PublicTranscriptEntry[], request: ChatRequest) {
  const { at } = mountAt(entries, request);
  return () => at.textContent ?? "";
}

/** Lets the reads land until the reply says `text` (bounded). */
async function untilSaid(drawn: () => string, text: string) {
  for (let i = 0; i < 200 && !drawn().includes(text); i++) await act(() => Bun.sleep(5));
  expect(drawn()).toContain(text);
}

/** The run's line, the first to unfold. */
const lineOf = (node: Element): Element | undefined =>
  node.getAttribute?.("aria-expanded")
    ? node
    : [...node.childNodes].map((child) => lineOf(child as Element)).find(Boolean);

/** The handler React holds for it, called as its click would. */
function toggle(at: Element) {
  const line = lineOf(at) as unknown as Record<string, { onClick: (event: object) => void }>;
  const key = Object.keys(line).find((name) => name.startsWith("__reactProps$"))!;
  act(() => line[key]!.onClick({ preventDefault() {}, nativeEvent: {} }));
}

/** `run_1` launched another, which its own message names by its package alone. */
const calls = [assistantEntry("n_1", [launch("n_c", "child")]), launched("n_c", "run_2")];
const child = {
  id: "run_2",
  status: "running",
  agent_name: "Recherche",
  sub_runs: { total: 7, active: 1, failed: 0 },
};

describe("a run the reply launched, as read", () => {
  const reply = [assistantEntry("e_a", [launch("c_1", "digest")]), launched("c_1", "run_1")];
  const lead = {
    id: "run_1",
    status: "running",
    agent_name: "Lead",
    sub_runs: { total: 1, active: 1, failed: 0 },
  };

  it("says what its row does: its agent's name, not its package's, and its sub-agents", async () => {
    const drawn = mount(reply, api({ run_1: lead }, [], []));
    await untilSaid(drawn, "Lead");
    expect(drawn()).toContain("common:status.running · transcript.run.subAgents:1");
    expect(drawn()).not.toContain("@acme/digest");
  });

  it("announces its end once its row says so, the launch having answered `pending`", async () => {
    const drawn = mount(reply, api({ run_1: { ...lead, status: "success" } }, [], []));
    await untilSaid(drawn, "Lead");
    // On its line, then in its status region.
    expect(drawn()).toMatch(/transcript\.run\.ended.*transcript\.run\.ended/);
  });

  it("says of one that ended on a question that it waits for an answer, no failure and no success", async () => {
    const { at } = mountAt(reply, api({ run_1: { ...lead, status: "input_required" } }, [], []));
    await untilSaid(() => at.textContent ?? "", "Lead");
    // On its line, then in its status region.
    expect(at.textContent).toMatch(/(common:status\.input_required.*){2}/);
    expect(at.textContent).not.toContain("transcript.run.ended");
    expect(at.textContent).not.toContain("tool.reads.failed");
  });

  it("open, says of the runs inside it what its tree does", async () => {
    setActivityAutoOpenEnabled(true);
    const drawn = mount(reply, api({ run_1: lead }, calls, [child]));
    await untilSaid(drawn, "Recherche");
    expect(drawn()).toContain("common:status.running · transcript.run.subAgents:7");
    expect(drawn()).not.toContain("@acme/child");
  });

  it("counts the tools of a run in flight while it is open alone: folded, nothing counts them", async () => {
    setActivityAutoOpenEnabled(true);
    const drawn = mount(reply, api({ run_1: lead }, calls, [child]));
    await untilSaid(drawn, "transcript.run.tools:1");
    // The row has a read of its own, which may land after the transcript.
    await untilSaid(drawn, "Lead");
    act(() => setActivityAutoOpenEnabled(false));
    expect(drawn()).toContain("Lead");
    expect(drawn()).not.toContain("transcript.run.tools");
  });
});

describe("a run with external tools, open in the thread", () => {
  const reply = [assistantEntry("e_a", [launch("c_1", "digest")]), launched("c_1", "run_1")];
  const transcript = [
    toolEntry("n_1", [toolResponsePart("n_0", "Blue", { name: "pick_color" })]),
    assistantEntry("n_2", [
      { type: "tool_call", id: "n_c", name: "ask_question", arguments: {}, client: true },
    ]),
  ];
  const row = (status: string) => ({ id: "run_1", status, agent_name: "Digest" });

  it("shows what it received and called, in no activity", async () => {
    setActivityAutoOpenEnabled(true);
    const live = mount(reply, api({ run_1: row("running") }, transcript, []));
    await untilSaid(live, "pick_color");
    await untilSaid(live, "Digest");
    expect(live()).toContain("transcript.externalTool.received");
    expect(live()).toContain("transcript.run.tools:1");
    expect(live()).not.toContain("transcript.externalTool.called");
    unmount();
    setActivityAutoOpenEnabled(false);

    const { at } = mountAt(reply, api({ run_1: row("success") }, transcript, []));
    await untilSaid(() => at.textContent ?? "", "Digest");
    toggle(at);
    await untilSaid(() => at.textContent ?? "", "transcript.externalTool.called");
    expect(at.textContent).toContain("transcript.externalTool.received");
    expect(at.textContent).not.toContain("tool.reads.failed");
  });
});

describe("an agent's answer under its run's line", () => {
  const call = assistantEntry("e_a", [
    toolCallPart("c_1", "continue_run", { agent: "digest", answer_to: "user" }),
  ]);
  const record = stepEntry("e_l", "run_launched", {
    tool_call_id: "c_1",
    runId: "run_1",
    spaceId: "spc_1",
    packageId: "@acme/digest",
  });
  const answer = toolEntry("e_r", [
    toolResponsePart("c_1", runResponse({ id: "run_1" }, { text: "Tout est prêt.", shown: true })),
  ]);
  const row = { id: "run_1", status: "success", agent_name: "Digest" };

  /** The elements under `node` holding `attribute` with `value`. */
  function withAttribute(node: Element, attribute: string, value: string): Element[] {
    const inside = [...node.childNodes].flatMap((child) =>
      withAttribute(child as Element, attribute, value),
    );
    return node.getAttribute?.(attribute) === value ? [node, ...inside] : inside;
  }

  const expanded = (at: Element) => lineOf(at)?.getAttribute("aria-expanded");

  it("shows the run at work, then the answer, its end said once", async () => {
    const { at, redraw } = mountAt([call, record], api({ run_1: row }, [], []));
    await untilSaid(() => at.textContent ?? "", "Digest");
    expect(withAttribute(at, "role", "group")).toHaveLength(0);
    const said = withAttribute(at, "role", "status").find(
      (region) => region.textContent === "transcript.run.ended",
    );
    expect(said).toBeDefined();

    redraw([call, record, answer], true);
    expect(withAttribute(at, "aria-label", "run.answerFrom")).toHaveLength(1);
    expect(at.textContent).toContain("Tout est prêt.");
    // The very region that said it, unchanged, and no other: nothing is announced anew.
    const regions = withAttribute(at, "role", "status");
    expect(regions).toEqual([said!]);
    expect(regions[0]?.textContent).toBe("transcript.run.ended");
  });

  it("reads the same once the turn ended, and opened again", async () => {
    const settled = [call, record, answer, turnEndEntry("e_end")];
    const live = mountAt([call, record, answer], api({ run_1: row }, [], []));
    await untilSaid(() => live.at.textContent ?? "", "Digest");
    const during = live.at.textContent;
    live.redraw(settled, false);
    expect(live.at.textContent).toBe(during);
    unmount();

    const again = mountAt(settled, api({ run_1: row }, [], []));
    again.redraw(settled, false);
    await untilSaid(() => again.at.textContent ?? "", "Digest");
    expect(again.at.textContent).toBe(during);
  });

  it("folds the work the reader followed as it comes", async () => {
    setActivityAutoOpenEnabled(true);
    const { at, redraw } = mountAt(
      [call, record],
      api({ run_1: { ...row, status: "running" } }, calls, []),
    );
    await untilSaid(() => at.textContent ?? "", "Digest");
    expect(expanded(at)).toBe("true");
    expect(withAttribute(at, "role", "group")).toHaveLength(0);

    redraw([call, record, answer], true);
    expect(expanded(at)).toBe("false");
    expect(withAttribute(at, "aria-label", "run.answerFrom")).toHaveLength(1);
  });

  it("stays under the line the reader unfolds, its sub-runs within", async () => {
    const lead = { ...row, sub_runs: { total: 1, active: 0, failed: 0 } };
    const ended = { ...child, status: "success" };
    const { at } = mountAt([call, record, answer], api({ run_1: lead }, calls, [ended]));
    const drawn = () => at.textContent ?? "";
    await untilSaid(drawn, "transcript.run.subAgents:1");
    expect(expanded(at)).toBe("false");
    expect(drawn()).not.toContain("Recherche");

    toggle(at);
    expect(expanded(at)).toBe("true");
    await untilSaid(drawn, "Recherche");
    expect(drawn()).toMatch(/Digest.*Recherche.*Tout est prêt\./s);
    expect(withAttribute(at, "aria-label", "run.answerFrom")).toHaveLength(1);

    toggle(at);
    expect(expanded(at)).toBe("false");
    expect(drawn()).toContain("Tout est prêt.");
  });
});
