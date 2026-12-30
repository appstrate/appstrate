// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { boundContent } from "@appstrate/core/bounded-content";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  activityCounts,
  activityFacts,
  activityRunning,
  activityStep,
  blockKey,
  filterTranscriptItems,
  foundInside,
  itemAsText,
  nestedRunItems,
  openBlocks,
  stepText,
  toolCallOutcome,
  toolCallText,
  transcriptAsText,
  transcriptBlocks,
  transcriptCounts,
  transcriptItems,
  workPlace,
  type ActivityBlock,
  type StepItem,
  type ToolCallItem,
} from "../src/transcript/transcript-rows.ts";

const t = (key: string, params?: Record<string, string | number>) =>
  params?.count === undefined ? key : `${key}:${params.count}`;

const user = (id: string, content: string): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content }],
});

const step = (
  id: string,
  type: Extract<PublicTranscriptEntry, { kind: "step" }>["type"],
  level: "debug" | "info" | "warn" | "error",
  data: Record<string, unknown> = {},
): PublicTranscriptEntry => ({ id, turn_id: "trn_1", kind: "step", type, level, data });

const call = (id: string, callId: string, name: string, lookup = false): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  parts: [
    {
      type: "tool_call",
      id: callId,
      name,
      arguments: { q: callId },
      ...(lookup ? { lookup } : {}),
    },
  ],
});

const response = (
  id: string,
  callId: string,
  is_error = false,
  extra: Record<string, unknown> = {},
): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "tool",
  parts: [
    {
      type: "tool_call_response",
      id: callId,
      response: is_error ? "boom" : { content: [{ type: "text", text: "ok" }] },
      is_error,
      ...extra,
    },
  ],
});

const assistant = (
  id: string,
  parts: Extract<PublicTranscriptEntry, { role: "assistant" }>["parts"],
): PublicTranscriptEntry => ({ id, turn_id: "trn_1", kind: "message", role: "assistant", parts });

describe("a call of the platform's log tool", () => {
  const LOG = "appstrate_platform__log";
  const said = step("2", "log", "info", { message: "Reading" });
  const drawn = (items: ReturnType<typeof transcriptItems>) =>
    transcriptBlocks(items).map((block) => block.id);

  it("is no line: the step it writes holds its words", () => {
    const items = transcriptItems(
      [call("1", "c1", LOG), said, response("3", "c1"), call("4", "c2", "search")],
      [],
      { running: true },
    );
    expect(drawn(items)).toEqual(["2", "activity:4:0:0"]);
    // Counted, filtered or searched, it is a call like another.
    expect(transcriptCounts(items).tools).toBe(2);
  });

  it("is no line while it streams or runs", () => {
    const live = {
      turn_id: "trn_1",
      message: "m1",
      seq: 1,
      parts: [{ index: 0, type: "tool_call" as const, id: "c9", name: LOG, content: "{" }],
    };
    expect(drawn(transcriptItems([call("1", "c1", LOG)], [live], { running: true }))).toEqual([]);
  });

  it("is drawn when it wrote no step: failed, or cut short", () => {
    const items = transcriptItems(
      [call("1", "c1", LOG), response("2", "c1", true), user("3", "go"), call("4", "c2", LOG)],
      [],
      { running: false },
    );
    expect(drawn(items)).toEqual(["activity:1:0:0", "3", "activity:4:0:0"]);
  });
});

describe("a call of the runner that writes its own step", () => {
  const published = step("3", "file_published", "info", { name: "report.md" });
  const recorded = step("6", "output", "info", { output: { ok: true } });
  const blocks = (entries: PublicTranscriptEntry[], running = false) =>
    transcriptBlocks(transcriptItems(entries, [], { running })).map(({ id }) => id);

  it("is one line, the step's: a file by its name, then the output", () => {
    const entries = [
      assistant("1", [{ type: "text", content: "Writing." }]),
      call("2", "c1", "publish_file"),
      published,
      response("4", "c1"),
      call("5", "c2", "output"),
      recorded,
      response("7", "c2"),
    ];
    expect(blocks(entries)).toEqual(["1:0", "3", "6"]);
  });

  it("is drawn while it runs, and once it failed", () => {
    const running = call("2", "c1", "publish_file");
    expect(blocks([running], true)).toEqual(["activity:2:0:0"]);
    expect(blocks([running, response("3", "c1", true)])).toEqual(["activity:2:0:0"]);
  });

  it("is a frame when the tool is the application's own", () => {
    const own = assistant("1", [
      { type: "tool_call", id: "c1", name: "output", arguments: {}, client: true },
    ]);
    expect(blocks([own, response("2", "c1")])).toEqual(["1:0"]);
  });

  it("keeps each file in view, a line each", () => {
    const swept = ["1", "2"].map((id) => step(id, "file_published", "info", { name: id }));
    expect(blocks(swept)).toEqual(["1", "2"]);
  });
});

describe("transcriptItems", () => {
  it("draws a call with its response, and a call left unanswered as running or interrupted", () => {
    const entries = [
      user("1", "go"),
      call("2", "c1", "list_agents"),
      response("3", "c1", false, { duration_ms: 1200 }),
      call("4", "c2", "search"),
    ];
    const running = transcriptItems(entries, [], { running: true });
    expect(running.map((item) => item.kind)).toEqual(["message", "tool", "tool"]);
    const [, answered, open] = running as [unknown, ToolCallItem, ToolCallItem];
    expect(answered).toMatchObject({ state: "success", entryId: "2", responseEntryId: "3" });
    expect(answered.response?.duration_ms).toBe(1200);
    expect(open.state).toBe("running");
    const settled = transcriptItems(entries, [], { running: false });
    expect((settled[2] as ToolCallItem).state).toBe("interrupted");
  });

  it("draws a call its message's error cut short as interrupted, while the transcript goes on", () => {
    const cut = { ...call("1", "c1", "search"), finish_reason: "error" } as PublicTranscriptEntry;
    const entries = [cut, step("2", "error", "error"), call("3", "c2", "search")];
    const items = transcriptItems([...entries, response("4", "c2")], [], { running: true });
    expect(items.flatMap((item) => (item.kind === "tool" ? [item.state] : []))).toEqual([
      "interrupted",
      "success",
    ]);
    // Retried, the work goes on in the last activity, not in the one cut short.
    const blocks = transcriptBlocks(items);
    expect([...openBlocks(blocks, { open: {}, running: true, autoOpen: true })]).toEqual([
      "activity:3:0:0",
    ]);
  });

  it("draws no block for a question whose message was cut, and keeps its call", () => {
    const question = { type: "tool_call", id: "q", name: "ask_user", arguments: {} } as const;
    const asks = assistant("1", [{ ...question, question: true }]);
    const text = assistant("2", [{ type: "text", content: "Done." }]);
    for (const finish_reason of ["error", "cancelled"]) {
      const cut = { ...asks, finish_reason } as PublicTranscriptEntry;
      for (const running of [true, false]) {
        const items = transcriptItems([cut, text], [], { running });
        expect(items).toMatchObject([{ id: "1:0", question: true, state: "interrupted" }, {}]);
        expect(transcriptBlocks(items).map(({ id }) => id)).toEqual(["2:0"]);
      }
    }
  });

  it("marks a failed response an error", () => {
    const [item] = transcriptItems([call("1", "c", "x"), response("2", "c", true)], [], {
      running: false,
    }) as [ToolCallItem];
    expect(item.state).toBe("error");
  });

  it("keeps a response whose call it does not hold, and hides a turn's end", () => {
    const items = transcriptItems(
      [response("1", "lost"), step("2", "turn_end", "info", { input_tokens: 3 })],
      [],
      { running: false },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", callId: "lost", entryId: "1" });
  });

  it("joins consecutive text parts and leaves out empty ones", () => {
    const items = transcriptItems(
      [
        assistant("1", [
          { type: "text", content: "a" },
          { type: "text", content: "b" },
          { type: "reasoning", content: "" },
          { type: "text", content: "" },
        ]),
      ],
      [],
      { running: false },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "message", role: "assistant", id: "1:0" });
    expect(items[0]!.kind === "message" && items[0]!.parts).toHaveLength(2);
  });

  it("appends what the model is writing, its calls counted on one line after it", () => {
    const items = transcriptItems(
      [call("1", "c1", "x")],
      [
        {
          turn_id: "t",
          message: "m",
          seq: 1,
          parts: [
            { index: 0, type: "reasoning", content: "Thinking" },
            { index: 1, type: "tool_call", id: "c1", name: "x", content: "{}" },
            { index: 2, type: "tool_call", id: "c2", name: "y", content: '{"a":1' },
            { index: 3, type: "text", content: "Hello" },
            { index: 4, type: "tool_call", id: "c3", name: "y", content: "" },
          ],
        },
      ],
      { running: true },
    );
    expect(items.map((item) => `${item.kind}:${item.id}`)).toEqual([
      "tool:1:0",
      "reasoning:live:m:0",
      "message:live:m:3",
      "preparing:live:m:1",
    ]);
    expect(items[3]).toMatchObject({ entryId: null, count: 3 });
  });
});

describe("calls that bear the same id", () => {
  const made = (id: string, ...calls: { id: string; name?: string; q?: string }[]) =>
    assistant(
      id,
      calls.map(({ id: callId, name = "search", q }) => ({
        type: "tool_call",
        id: callId,
        name,
        arguments: { q },
      })),
    );
  const answers = (id: string, callId: string, words: string, is_error = false) =>
    response(id, callId, is_error, { response: words });
  const launched = (id: string, runId: string) =>
    step(id, "run_launched", "info", {
      tool_call_id: "call_1",
      runId,
      spaceId: "spc_1",
      packageId: "@acme/digest",
    });
  const read = (entries: PublicTranscriptEntry[], running = false) =>
    transcriptItems(entries, [], { running }).flatMap((item) =>
      item.kind === "tool"
        ? [[item.id, item.arguments, item.response?.response, item.state, item.launched?.runId]]
        : [],
    );

  it("each keep their arguments, their response, their run and how it ended", () => {
    const entries = [
      made("1", { id: "call_1", name: "start_run", q: "A" }),
      launched("2", "run_a"),
      answers("3", "call_1", "answer A"),
      made("4", { id: "call_1", name: "start_run", q: "B" }),
      launched("5", "run_b"),
      answers("6", "call_1", "refused", true),
      step("7", "child_run_ended", "info", { runs: [{ id: "run_a", status: "failed" }] }),
    ];
    expect(read(entries)).toEqual([
      ["1:0", { q: "A" }, "answer A", "success", "run_a"],
      ["4:0", { q: "B" }, "refused", "error", "run_b"],
    ]);
    const items = transcriptItems(entries, [], { running: false }) as ToolCallItem[];
    expect(items.slice(0, 2).map((item) => [item.runEnded, item.responseEntryId])).toEqual([
      ["failed", "3"],
      [undefined, "6"],
    ]);
  });

  it("are told apart while the second still runs", () => {
    const entries = [
      made("1", { id: "call_1", q: "A" }),
      answers("2", "call_1", "answer A"),
      made("3", { id: "call_1", q: "B" }),
    ];
    expect(read(entries, true)).toEqual([
      ["1:0", { q: "A" }, "answer A", "success", undefined],
      ["3:0", { q: "B" }, undefined, "running", undefined],
    ]);
  });

  it("leave without a response the one that got none", () => {
    const entries = [
      made("1", { id: "call_1", q: "A" }),
      made("2", { id: "call_1", q: "B" }),
      answers("3", "call_1", "answer B"),
    ];
    expect(read(entries)).toEqual([
      ["1:0", { q: "A" }, undefined, "interrupted", undefined],
      ["2:0", { q: "B" }, "answer B", "success", undefined],
    ]);
  });

  it("are answered in order when one message holds both", () => {
    const entries = [
      made("1", { id: "call_1", q: "A" }, { id: "call_2", q: "C" }, { id: "call_1", q: "B" }),
      answers("2", "call_1", "answer A"),
      answers("3", "call_1", "answer B"),
      answers("4", "call_1", "one too many"),
    ];
    expect(read(entries).map(([id, , words]) => [id, words])).toEqual([
      ["1:0", "answer A"],
      ["1:1", undefined],
      ["1:2", "answer B"],
      // Nothing is left for it to answer.
      ["4:0", "one too many"],
    ]);
  });

  it("have a run recorded before its call was stored go to that call, never to one answered", () => {
    const start = (id: string) => made(id, { id: "call_1", name: "start_run", q: id });
    const runs = (entries: PublicTranscriptEntry[]) =>
      read(entries, true).map(([id, , words, , runId]) => [id, words, runId]);
    expect(
      runs([
        made("1", { id: "call_1", q: "A" }),
        answers("2", "call_1", "found"),
        launched("3", "run_a"),
        start("4"),
        answers("5", "call_1", "launched"),
      ]),
    ).toEqual([
      ["1:0", "found", undefined],
      ["4:0", "launched", "run_a"],
    ]);
    // Two are held, the calls in one message or in two.
    const both = [launched("1", "run_a"), launched("2", "run_b")];
    const start_run = { id: "call_1", name: "start_run" };
    const twice = made("3", { ...start_run, q: "A" }, { ...start_run, q: "B" });
    expect(runs([...both, twice])).toEqual([
      ["3:0", undefined, "run_a"],
      ["3:1", undefined, "run_b"],
    ]);
    expect(runs([...both, start("3"), answers("4", "call_1", "A"), start("5")])).toEqual([
      ["3:0", "A", "run_a"],
      ["5:0", undefined, "run_b"],
    ]);
  });

  it("have each its run when one message launches both, whichever is answered first", () => {
    const start_run = { id: "call_1", name: "start_run" };
    const both = made("1", { ...start_run, q: "A" }, { ...start_run, q: "B" });
    const runs = (...after: PublicTranscriptEntry[]) =>
      read([both, ...after]).map(([, , words, , runId]) => [words, runId]);
    const [a, b] = [answers("4", "call_1", "A"), answers("5", "call_1", "B")];
    const expected = [
      ["A", "run_a"],
      ["B", "run_b"],
    ];
    expect(runs(launched("2", "run_a"), launched("3", "run_b"), a, b)).toEqual(expected);
    expect(runs(launched("2", "run_a"), a, launched("3", "run_b"), b)).toEqual(expected);
  });

  it("take nothing meant for a later one when their own response is lost", () => {
    const start = (id: string, q: string) => made(id, { id: "call_1", name: "start_run", q });
    const entries = [
      start("1", "A"),
      start("2", "B"),
      launched("3", "run_b"),
      launched("4", "run_c"),
      answers("5", "call_1", "B"),
      start("6", "C"),
    ];
    expect(read(entries).map(([id, , words, , runId]) => [id, words, runId])).toEqual([
      ["1:0", undefined, undefined],
      ["2:0", "B", "run_b"],
      ["6:0", undefined, "run_c"],
    ]);
  });

  describe("and a run launched under it", () => {
    const start = (id: string) => made(id, { id: "call_1", name: "appstrate__start_run" });
    const search = (id: string) => made(id, { id: "call_1", name: "crm__search" });
    const names = (id: string, runId: string) =>
      response(id, "call_1", false, { response: { id: runId, status: "success" } });
    const runs = (...entries: PublicTranscriptEntry[]) =>
      read(entries, true).map(([id, , , , runId]) => [id, runId]);

    it("draw it on the response that stands alone, once the message of its call was lost", () => {
      const lost = [launched("1", "run_a"), names("2", "run_a")];
      expect(runs(...lost)).toEqual([["2:0", "run_a"]]);
      expect(transcriptBlocks(transcriptItems(lost, [], { running: true }))).toMatchObject([
        { kind: "runs", id: "2:0" },
      ]);
      expect(runs(...lost, search("3"), answers("4", "call_1", "found"))).toEqual([
        ["2:0", "run_a"],
        ["3:0", undefined],
      ]);
      // It names none: its place says it, whatever bears its id after.
      const timeout = [launched("1", "run_a"), answers("2", "call_1", "timeout", true)];
      expect(runs(...timeout)).toEqual([["2:0", "run_a"]]);
      for (const next of [[search("3")], [search("3"), names("4", "run_a")]]) {
        expect(runs(...timeout, ...next)).toEqual([
          ["2:0", "run_a"],
          ["3:0", undefined],
        ]);
      }
      // Recorded before the call before it was answered, the run is that one's.
      expect(runs(search("0"), ...timeout, answers("3", "call_1", "found"))).toEqual([
        ["0:0", "run_a"],
        ["3:0", undefined],
      ]);
    });

    it("draw it on the only call of its id, though stored after it under a name that says nothing", () => {
      const early = [launched("1", "run_a"), search("2")];
      const cut = answers("3", "call_1", '{"id":"run_a","object":"run","resu');
      expect(runs(...early)).toEqual([["2:0", "run_a"]]);
      expect(runs(...early, cut)).toEqual([["2:0", "run_a"]]);
      expect(runs(...early, names("3", "run_a"))).toEqual([["2:0", "run_a"]]);
      // Its response names another run: its own call was lost.
      expect(runs(launched("1", "run_a"), start("2"), names("3", "run_b"))).toEqual([
        ["2:0", undefined],
      ]);
      expect(runs(...early, names("3", "run_b"))).toEqual([["2:0", undefined]]);
      // Answered before the launch, it is not the one: that one is not stored yet.
      expect(runs(search("1"), answers("2", "call_1", "found"), launched("3", "run_a"))).toEqual([
        ["1:0", undefined],
      ]);
    });

    it("draw it on none of several calls when none fits: its own was lost", () => {
      const later = [launched("1", "run_a"), search("2"), names("3", "run_b")];
      for (const next of [search("4"), start("4")]) {
        expect(runs(...later, next)).toEqual([
          ["2:0", undefined],
          ["4:0", undefined],
        ]);
      }
      // Nor on one that follows a launch, itself of another run.
      const other = [launched("1", "run_a"), start("2"), names("3", "run_b"), search("4")];
      expect(runs(...other)).toEqual([
        ["2:0", undefined],
        ["4:0", undefined],
      ]);
    });

    it("draw it on the one it fits of several calls whose names say nothing", () => {
      const first = [search("1"), answers("2", "call_1", "found")];
      const expected = [
        ["1:0", undefined],
        ["3:0", "run_a"],
      ];
      expect(runs(...first, search("3"), launched("4", "run_a"))).toEqual(expected);
      // Stored after the launch, its response says it.
      const early = [...first, launched("2b", "run_a"), search("3")];
      expect(runs(...early, names("4", "run_a"))).toEqual(expected);
      // So does it when the first one was left unanswered.
      expect(runs(search("1"), launched("2", "run_a"), search("3"), names("4", "run_a"))).toEqual(
        expected,
      );
    });

    it("draw it on a launch whose arguments were cut, its operation with them", () => {
      const whole = { operation_id: "runInline", body: { prompt: "p".repeat(3000) } };
      const cut = (id: string) =>
        assistant(id, [
          {
            type: "tool_call",
            id: "call_1",
            name: "appstrate_platform__invoke_operation",
            arguments: boundContent(whole),
          },
        ]);
      const first = [search("1"), answers("2", "call_1", "found")];
      const expected = [
        ["1:0", undefined],
        ["4:0", "run_a"],
      ];
      for (const made of [
        [cut("4"), launched("5", "run_a")],
        [launched("3", "run_a"), cut("4")],
      ]) {
        expect(runs(...first, ...made)).toEqual(expected);
        expect(runs(...first, ...made, names("6", "run_a"))).toEqual(expected);
        expect(runs(...first, ...made, answers("6", "call_1", "timeout", true))).toEqual(expected);
      }
      // A call that bears its id after it changes nothing.
      const early = [launched("1", "run_a"), cut("2"), answers("3", "call_1", "timeout", true)];
      for (const next of [search("4"), start("4")]) {
        expect(runs(...early, next)).toEqual([
          ["2:0", "run_a"],
          ["4:0", undefined],
        ]);
      }
      // The launch recorded after its message is surer than one whose own call was lost.
      expect(runs(launched("1", "run_a"), cut("2"), launched("3", "run_b"))).toEqual([
        ["2:0", "run_b"],
      ]);
    });

    it("give each of two launches to the call whose response names its run", () => {
      const twice = { id: "call_1", name: "start_run" };
      expect(
        runs(
          made("1", twice, twice),
          launched("2", "run_b"),
          launched("3", "run_a"),
          names("4", "run_a"),
          names("5", "run_b"),
        ),
      ).toEqual([
        ["1:0", "run_a"],
        ["1:1", "run_b"],
      ]);
    });

    it("give it to the call that launches, not to an older one left unanswered", () => {
      const early = [search("1"), launched("2", "run_a"), start("3")];
      const expected = [
        ["1:0", undefined],
        ["3:0", "run_a"],
      ];
      expect(runs(...early)).toEqual(expected);
      expect(runs(...early, names("4", "run_a"))).toEqual(expected);
      // Both launch: only the response tells.
      expect(runs(start("1"), launched("2", "run_a"), start("3"), names("4", "run_a"))).toEqual(
        expected,
      );
    });

    it("keep it from a call that only reads that run", () => {
      expect(runs(start("1"), launched("2", "run_a"), search("3"), names("4", "run_a"))).toEqual([
        ["1:0", "run_a"],
        ["3:0", undefined],
      ]);
    });

    it("draw it on a line of its own, at its place, once settled without its call or its response", () => {
      const entries = [
        search("1"),
        answers("2", "call_1", "found"),
        launched("3", "run_a"),
        launched("4", "run_b"),
        assistant("5", [{ type: "text", content: "Done." }]),
        step("6", "child_run_ended", "info", { runs: [{ id: "run_a", status: "failed" }] }),
      ];
      const items = transcriptItems(entries, [], { running: false });
      expect(items.map(({ id }) => id)).toEqual(["1:0", "3:0", "4:0", "5:0", "6"]);
      expect(items[1]).toMatchObject({ launched: { runId: "run_a" }, runEnded: "failed" });
      expect(transcriptBlocks(items).map(({ kind, id }) => [kind, id])).toEqual([
        ["activity", "activity:1:0:0"],
        ["runs", "3:0"],
        ["runs", "4:0"],
        ["message", "5:0"],
      ]);
      expect(transcriptCounts(items)).toMatchObject({ tools: 3, errors: 0 });
      expect(toolCallText(items[1] as ToolCallItem, t)).toMatchObject({
        label: "tool.name.start_run",
        idText: "@acme/digest",
      });
    });

    it("draw it on no line of its own while its call may still be stored, nor once a call has it", () => {
      const early = [launched("1", "run_a")];
      expect(transcriptItems(early, [], { running: true })).toEqual([]);
      for (const running of [true, false]) {
        const items = transcriptItems([...early, start("2")], [], { running });
        expect(items.map(({ id }) => id)).toEqual(["2:0"]);
      }
    });

    it("draw it on a call whose name says nothing", () => {
      expect(runs(search("1"), launched("2", "run_a"))).toEqual([["1:0", "run_a"]]);
    });
  });

  it("are results of the run before under a line each", () => {
    const given = { name: "ask_question" };
    const items = transcriptItems(
      [response("1", "call_1", false, given), response("2", "call_1", false, given)],
      [],
      { running: true },
    );
    expect(items.map((item) => item.id)).toEqual(["1:0", "2:0"]);
  });
});

describe("the calls a message in progress holds", () => {
  const writing = (
    ...parts: { type: "reasoning" | "tool_call"; id?: string; name?: string; content?: string }[]
  ) => [
    {
      turn_id: "trn_1",
      message: "m",
      seq: 1,
      parts: parts.map((part, index) => ({ index, content: "{", ...part })),
    },
  ];
  const c = (id: string, name = "search") => ({ type: "tool_call" as const, id, name });
  const activities = (...read: Parameters<typeof transcriptItems>) =>
    transcriptBlocks(transcriptItems(...read)).flatMap((block) =>
      block.kind === "activity" ? [block.id] : [],
    );

  it("are a step of the activity in hand, which keeps its id once they are stored", () => {
    const thought = { type: "reasoning" as const, content: "Look for" };
    const stored = (...calls: string[]) =>
      calls.map((id) => ({ type: "tool_call" as const, id, name: "search", arguments: {} }));
    // The calls of an earlier message bear the same ids.
    const earlier = [
      assistant("1", stored("c1", "c2")),
      response("2", "c1"),
      response("3", "c2"),
      user("4", "again"),
    ];
    for (const before of [[], [thought]]) {
      const [writes] = transcriptBlocks(
        transcriptItems(earlier, writing(...before, c("c1"), c("c2")), { running: true }),
      ).slice(-1) as [ActivityBlock];
      const entry = { ...assistant("5", [...before, ...stored("c1", "c2")]), message: "m" };
      const blocks = transcriptBlocks(transcriptItems([...earlier, entry], [], { running: true }));
      expect(writes.items.map((item) => item.kind)).toEqual([
        ...before.map(({ type }) => type),
        "preparing",
      ]);
      expect(blocks.at(-1)!.id).toBe(writes.id);
      expect(new Set(blocks.map((block) => block.id)).size).toBe(3);
      expect(activityRunning(writes.items)).toBe(true);
      expect(activityStep(writes.items, t)).toEqual({ label: "tool.preparing:2" });
    }
  });

  it("keep one activity from another of the same message", () => {
    const parts = [
      { type: "reasoning" as const, content: "First" },
      { type: "text" as const, content: "Here" },
      { type: "reasoning" as const, content: "Then" },
    ];
    const live = [
      {
        turn_id: "trn_1",
        message: "m",
        seq: 1,
        parts: parts.map((part, index) => ({ index, ...part })),
      },
    ];
    const writes = activities([], live, { running: true });
    expect(new Set(writes).size).toBe(2);
    const entry = { ...assistant("1", parts), message: "m" };
    expect(activities([entry], [], { running: true })).toEqual(writes);
  });

  it("leave each text its key once it is stored, several in a row being one", () => {
    const text = (content: string) => ({ type: "text" as const, content });
    const parts = [text("Here"), text(" it is"), c("c1"), text("Done")];
    const live = [
      {
        turn_id: "trn_1",
        message: "m",
        seq: 1,
        parts: parts.map((part, index) => ({ index, content: "{", ...part })),
      },
    ];
    const keys = (...read: Parameters<typeof transcriptItems>) =>
      transcriptBlocks(transcriptItems(...read)).map(blockKey);
    const written = keys([], live, { running: true });
    expect(new Set(written).size).toBe(4);
    const stored = [parts[0]!, parts[1]!, { ...c("c1"), arguments: {} }, parts[3]!];
    const entry = { ...assistant("1", stored as Parameters<typeof assistant>[1]), message: "m" };
    const [first, activity, second] = keys([entry], [], { running: true });
    expect(written).toEqual([first!, "live:m:1", second!, activity!]);
  });

  describe("leave each other activity of the message its id", () => {
    type Parts = Parameters<typeof assistant>[1];
    const made = (id: string, name: string) =>
      ({ type: "tool_call", id, name, arguments: {} }) as Parts[number];
    const text = { type: "text", content: "Here" } as Parts[number];
    const thought = { type: "reasoning", content: "Then" } as Parts[number];
    const stored = (parts: Parts, ...after: PublicTranscriptEntry[]) =>
      activities(
        [{ ...assistant("1", parts), message: "m" } as PublicTranscriptEntry, ...after],
        [],
        { running: true },
      );

    it("when a call goes, its step standing for it", () => {
      for (const between of [
        text,
        made("r", "start_run"),
        { ...made("q", "ask_user"), question: true } as Parts[number],
      ]) {
        const parts = [made("p", "publish_file"), between, made("s", "crm__search")];
        const [first, second] = stored(parts);
        expect(second).toBeDefined();
        expect(second).not.toBe(first);
        expect(stored(parts, response("2", "p"))).toEqual([second!]);
        // Failed, it is drawn again.
        expect(stored(parts, response("2", "p", true))).toEqual([first!, second!]);
      }
    });

    it("when a question is refused", () => {
      const parts = [
        { ...made("q", "ask_user"), question: true } as Parts[number],
        made("s", "crm__search"),
      ];
      expect(stored(parts, response("2", "q", true))).toEqual(stored(parts));
    });

    it("once the message is stored", () => {
      const live = (parts: Parts) =>
        activities(
          [],
          [
            {
              turn_id: "trn_1",
              message: "m",
              seq: 1,
              parts: parts.map((part, index) =>
                part.type === "tool_call"
                  ? { index, type: part.type, id: part.id, name: part.name, content: "{" }
                  : { index, type: part.type, content: part.content },
              ),
            },
          ],
          { running: true },
        );
      const log = made("l", "appstrate_platform__log");
      for (const parts of [
        [text, text, made("s", "crm__search")],
        [text, log, text, thought],
        [log, text, made("s", "crm__search")],
        [made("r", "start_run"), thought],
      ]) {
        const [writes, ...others] = live(parts);
        expect(others).toEqual([]);
        expect(stored(parts)).toEqual([writes!]);
      }
    });
  });

  it("are named by the last one in progress, whichever ended", () => {
    const calls = [call("1", "c1", "search"), call("2", "c2", "list_files")];
    const [block] = transcriptBlocks(
      transcriptItems([...calls, response("3", "c2")], [], { running: true }),
    ) as [ActivityBlock];
    expect(activityStep(block.items, t)).toMatchObject({ label: "tool.name.search" });
  });

  it("count no call made, and leave the reasoning before them in reach", () => {
    const facts = (...parts: Parameters<typeof writing>) =>
      activityFacts(
        transcriptItems([], writing(...parts), { running: true }) as ActivityBlock["items"],
      );
    expect(facts(c("c1"))).toMatchObject({ calls: 0, actions: 0, saysMore: false });
    const thought = { type: "reasoning" as const, content: "One line" };
    expect(facts(thought)).toMatchObject({ saysMore: false });
    expect(facts(thought, c("c1"))).toMatchObject({ calls: 0, saysMore: true });
  });

  it("leave out a log and a question, and hold a run launched like any other call", () => {
    const [log, question] = ["log", "ask_user"].map((name) =>
      c(name, `appstrate_platform__${name}`),
    );
    const items = transcriptItems([], writing(log!, question!, c("c2", "start_run")), {
      running: true,
    });
    expect(items).toMatchObject([{ kind: "preparing", id: "live:m:2", entryId: null, count: 1 }]);
    expect(transcriptBlocks(items).map((block) => block.kind)).toEqual(["activity"]);
  });
});

describe("where a running transcript shows that its agent works", () => {
  const live = (part: { type: "text" | "reasoning"; content: string }) => [
    { turn_id: "trn_1", message: "m", seq: 1, parts: [{ index: 0, ...part }] },
  ];
  const at = (entries: PublicTranscriptEntry[], writes: Parameters<typeof live>[0][] = []) =>
    workPlace(transcriptBlocks(transcriptItems(entries, writes.flatMap(live), { running: true })));
  const said = assistant("9", [{ type: "text", content: "Here" }]);
  const asks = assistant("9", [
    { type: "tool_call", id: "q", name: "ask_user", arguments: {}, question: true },
  ]);

  it("is the line of the activity it is on: it thinks, calls, or thinks after a call", () => {
    expect(at([], [{ type: "reasoning", content: "Look for" }])).toBe("line");
    expect(at([call("1", "c", "search")])).toBe("line");
    expect(at([call("1", "c", "search"), response("2", "c")])).toBe("line");
  });

  it("is that line too while a run launched with the call goes", () => {
    const run = { type: "tool_call" as const, id: "r", name: "start_run", arguments: {} };
    const search = { type: "tool_call" as const, id: "c", name: "search", arguments: {} };
    for (const calls of [
      [run, search],
      [search, run],
    ]) {
      expect(at([assistant("1", calls)])).toBe("line");
      expect(at([assistant("1", calls), response("2", "c")])).toBe("none");
      expect(at([assistant("1", calls), response("2", "c"), response("3", "r")])).not.toBe("none");
    }
  });

  it("is not on a question it went on from, its refusal lost", () => {
    const search = call("91", "c", "search");
    expect(at([asks, search])).toBe("line");
    expect(at([asks, search, response("92", "c")])).toBe("line");
    expect(at([asks], [{ type: "text", content: "Finally" }])).toBe("text");
  });

  it("is nowhere while it waits for a run, an answer or an external tool", () => {
    expect(at([call("1", "r", "start_run")])).toBe("none");
    expect(at([asks])).toBe("none");
    const own = assistant("1", [
      { type: "tool_call", id: "c", name: "own", arguments: {}, client: true },
    ]);
    expect(at([own])).toBe("none");
  });

  it("is the text it writes, stored or not", () => {
    expect(at([], [{ type: "text", content: "He" }])).toBe("text");
    expect(at([said])).toBe("text");
  });

  it("is the row under it when nothing drawn says so", () => {
    expect(at([])).toBe("row");
    expect(at([user("1", "go")])).toBe("row");
    const ended = response("2", "r", false, { response: { id: "run_1", status: "success" } });
    expect(at([call("1", "r", "start_run"), ended])).toBe("row");
    expect(at([said, step("10", "error", "error")])).toBe("row");
    expect(at([step("1", "log", "info", { message: "On it." })])).toBe("row");
    expect(at([asks, response("10", "q", true)])).toBe("row");
  });
});

describe("a run's system instructions", () => {
  const system: PublicTranscriptEntry = {
    id: "0",
    turn_id: "trn_1",
    kind: "message",
    role: "system",
    parts: [{ type: "text", content: "## System\nYou run on the platform." }],
  };
  const items = transcriptItems([system, user("1", "Do it.")], [], { running: false });

  it("are a message item of their own, never joined to what follows", () => {
    expect(items[0]).toMatchObject({ kind: "message", id: "0", role: "system" });
    expect(transcriptBlocks(items).map((block) => block.id)).toEqual(["0", "1"]);
  });

  it("are a message for the filters, found by their text, copied in full", () => {
    const keep = (filters: Parameters<typeof filterTranscriptItems>[1]["filters"], query = "") =>
      filterTranscriptItems(items, { filters, query, locale: "en", t }).map((item) => item.id);
    expect(keep(["messages"])).toEqual(["0", "1"]);
    expect(keep(["steps"])).toEqual([]);
    expect(keep([], "platform")).toEqual(["0"]);
    expect(transcriptCounts(items).messages).toBe(2);
    expect(itemAsText(items[0]!, t)).toBe("[system] ## System\nYou run on the platform.");
  });

  it("are not drawn by a run nested in a transcript", () => {
    expect(nestedRunItems([system, user("1", "Do it.")], [], { running: false })).toEqual([]);
  });
});

describe("transcriptBlocks", () => {
  const items = transcriptItems(
    [
      user("1", "go"),
      assistant("2", [
        { type: "reasoning", content: "Plan" },
        { type: "tool_call", id: "a", name: "search", arguments: {}, lookup: true },
        { type: "tool_call", id: "b", name: "start_run", arguments: {} },
        { type: "tool_call", id: "c", name: "write", arguments: {} },
      ]),
      response("3", "a"),
      response("4", "c", true),
      step("5", "compaction", "info"),
      step("6", "retry", "info", { message: "one" }),
      step("7", "warning", "warn", { message: "careful" }),
      step("8", "log", "debug", { message: "lone" }),
      assistant("9", [{ type: "text", content: "done" }]),
    ],
    [],
    { running: false },
  );

  it("folds activities around a standalone call, and draws the warning alone of the steps", () => {
    const blocks = transcriptBlocks(items);
    expect(blocks.map((block) => block.kind)).toEqual([
      "message",
      "activity",
      "runs",
      "activity",
      "step",
      "step",
      "message",
    ]);
    expect(blocks.slice(4, 6).map((block) => block.id)).toEqual(["7", "8"]);
  });

  it("draws no routine step, whatever it records, and one activity across it", () => {
    const drawn = transcriptItems(
      [
        step("1", "runtime_ready", "info"),
        call("2", "a", "search"),
        response("3", "a"),
        step("4", "compaction", "info"),
        step("5", "retry", "debug", { message: "again" }),
        step("6", "child_run_ended", "info", { runs: [{ id: "run_a", status: "failed" }] }),
        call("7", "b", "search"),
        step("8", "child_run_alert", "warn", { reason: "silent", run: { id: "run_a" } }),
        step("9", "error", "error", { message: "quota" }),
      ],
      [],
      { running: true },
    );
    expect(drawn).toHaveLength(8);
    const blocks = transcriptBlocks(drawn);
    expect(blocks.map((block) => block.id)).toEqual(["activity:2:0:0", "8", "9"]);
    expect((blocks[0] as ActivityBlock).items.map((item) => item.id)).toEqual(["2:0", "7:0"]);
  });

  it("draws what the agent told its user, a line each", () => {
    const told = transcriptItems(
      [
        step("1", "compaction", "info"),
        step("2", "log", "info", { message: "Starting." }),
        step("3", "log", "debug", { message: "Halfway." }),
      ],
      [],
      { running: false },
    );
    expect(transcriptBlocks(told).map((block) => block.id)).toEqual(["2", "3"]);
  });

  it("counts what the agent told its user among the messages, not the system steps", () => {
    const told = transcriptItems(
      [step("1", "log", "warn", { message: "Slow source." }), step("2", "runtime_ready", "info")],
      [],
      { running: false },
    );
    expect(transcriptCounts(told)).toEqual({
      messages: 1,
      tools: 0,
      steps: 1,
      warnings: 1,
      errors: 0,
    });
    const keep = (filter: "messages" | "steps") =>
      filterTranscriptItems(told, { filters: [filter], query: "", locale: "en", t }).map(
        (item) => item.id,
      );
    expect(keep("messages")).toEqual(["1"]);
    expect(keep("steps")).toEqual(["2"]);
  });

  it("opens what the reader opened and what holds the linked item", () => {
    const blocks = transcriptBlocks(items);
    const activity = blocks[1]!.id;
    const settled = { open: {}, running: false, autoOpen: true };
    expect([...openBlocks(blocks, settled)]).toEqual([]);
    expect([...openBlocks(blocks, { ...settled, open: { [activity]: true } })]).toEqual([activity]);
    expect([...openBlocks(blocks, { ...settled, focusItemId: "2:1" })]).toEqual([activity]);
    // A block that does not fold is none to open.
    expect([...openBlocks(blocks, { ...settled, focusItemId: "7" })]).toEqual([]);
  });

  it("opens the tail of a growing transcript only for a reader who follows the work", () => {
    const growing = transcriptBlocks(items.slice(0, 2));
    const tail = growing[1]!.id;
    const following = { open: {}, running: true, autoOpen: true };
    expect([...openBlocks(growing, following)]).toEqual([tail]);
    expect(openBlocks(growing, { ...following, autoOpen: false }).size).toBe(0);
    // The reader's own choice holds either way.
    expect(openBlocks(growing, { ...following, open: { [tail]: false } }).size).toBe(0);
    expect([
      ...openBlocks(growing, { open: { [tail]: true }, running: true, autoOpen: false }),
    ]).toEqual([tail]);
  });

  it("reads an activity's facts: lookups, actions, failures, reasoning runs", () => {
    const activity = transcriptBlocks(items)[1] as ActivityBlock;
    const facts = activityFacts(activity.items);
    expect(facts).toMatchObject({ calls: 1, lookups: 1, actions: 0, failed: 0, reasoningRuns: 1 });
    const second = transcriptBlocks(items)[3] as ActivityBlock;
    expect(activityFacts(second.items)).toMatchObject({ calls: 1, actions: 1, failed: 1 });
    expect(activityCounts(t, { lookups: 3, actions: 1 })).toBe(
      "tool.reads.done:3 · tool.actions.done:1",
    );
    expect(activityCounts(t, { lookups: 0, actions: 0 })).toBe("");
  });

  it("titles an activity of reasoning alone", () => {
    const [only] = transcriptBlocks(
      transcriptItems([assistant("1", [{ type: "reasoning", content: "**Plan**\n\nmore" }])], [], {
        running: false,
      }),
    ) as [ActivityBlock];
    expect(activityFacts(only.items)).toMatchObject({ title: "Plan", saysMore: true });
  });
});

describe("a call of an external tool", () => {
  const asks = (id: string, callId: string, name = "ask_question") =>
    assistant(id, [
      { type: "tool_call", id: callId, name, arguments: { q: "Which?" }, client: true },
    ]);
  const entries = [call("1", "c1", "search"), response("2", "c1"), asks("3", "c2")];
  const last = (...args: Parameters<typeof transcriptItems>) =>
    transcriptItems(...args).at(-1) as ToolCallItem;

  it("runs while the run does, then was handed over by an end that hands its calls over", () => {
    expect(last(entries, [], { running: true }).state).toBe("running");
    expect(last(entries, [], { running: false, handsOver: true }).state).toBe("handed_over");
    // Failed, timed out or cancelled, the run handed nothing over.
    expect(last(entries, [], { running: false, handsOver: false }).state).toBe("interrupted");
  });

  it("failed when it was refused, whatever the run's end", () => {
    const refused = [asks("1", "c1"), response("2", "c1", true)];
    expect(last(refused, [], { running: false, handsOver: true }).state).toBe("error");
  });

  it("is no other tool's: one of the agent's left unanswered was interrupted", () => {
    const own = [call("1", "c1", "search")];
    expect(last(own, [], { running: false, handsOver: true }).state).toBe("interrupted");
  });

  it("is a call the agent made, and no failure", () => {
    const items = transcriptItems(entries, [], { running: false, handsOver: true });
    expect(transcriptCounts(items)).toMatchObject({ tools: 2, errors: 0 });
    expect(itemAsText(items.at(-1)!, t)).toBe(
      '[external_tool:handed_over] ask_question\n  {"q":"Which?"}',
    );
  });

  it("is a block of its own, between the activities around it", () => {
    const around = [...entries, call("4", "c3", "search")];
    const items = transcriptItems(around, [], { running: false, handsOver: true });
    expect(transcriptBlocks(items).map(({ kind }) => kind)).toEqual([
      "activity",
      "tool",
      "activity",
    ]);
  });

  it("keeps its own name and block when a tool of the platform shares it", () => {
    for (const name of ["search", "start_run"]) {
      const item = last([asks("1", "c1", name)], [], { running: true });
      const translated = (key: string) => (key.startsWith("tool.name.") ? "Translated" : key);
      expect(toolCallText(item, translated)).toMatchObject({ label: name });
      expect(transcriptBlocks([item])).toEqual([item]);
    }
  });
});

describe("the result of an external tool the run before called", () => {
  const result = (id: string, callId: string, text: string) =>
    response(id, callId, false, {
      name: "ask_question",
      response: { content: [{ type: "text", text }] },
    });
  const system: PublicTranscriptEntry = {
    id: "3",
    turn_id: "trn_1",
    kind: "message",
    role: "system",
    parts: [{ type: "text", content: "Rules" }],
  };
  // The second one reads as a failure, and the id of the first is borne by a call of this run too.
  const entries = [
    result("1", "c1", "Blue"),
    result("2", "c2", '{"error":"dismissed"}'),
    system,
    user("4", "Go on"),
    call("5", "c1", "search"),
  ];
  const items = transcriptItems(entries, [], { running: false, handsOver: true });

  it("follows the instructions under its tool's name, never as a call nor its answer", () => {
    expect(items.map((item) => item.id)).toEqual(["3", "1:0", "2:0", "4", "5:0"]);
    expect(items[1]).toMatchObject({ name: "ask_question", callId: "c1", entryId: "1" });
    expect(items[4]).toMatchObject({ state: "interrupted", responseEntryId: null });
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    expect(transcriptBlocks(items).map((block) => block.kind)).toEqual([
      "message",
      "client_result",
      "client_result",
      "message",
      "activity",
    ]);
  });

  it("is counted among the messages: no tool call, no error", () => {
    expect(transcriptCounts(items.slice(0, 4))).toEqual({
      messages: 4,
      tools: 0,
      steps: 0,
      warnings: 0,
      errors: 0,
    });
  });

  it("is found by its tool and its content, and copied with both", () => {
    const found = (query: string) =>
      filterTranscriptItems(items, { filters: [], query, locale: "en", t }).map((item) => item.id);
    expect(found("ask_question")).toEqual(["1:0", "2:0"]);
    expect(found("blue")).toEqual(["1:0"]);
    expect(itemAsText(items[1]!, t)).toBe("[external_tool:result] ask_question\n  → Blue");
  });

  it("is drawn in a run nested in another transcript too", () => {
    const nested = nestedRunItems(entries, [], { running: true });
    expect(nested.map((item) => item.kind)).toEqual(["client_result", "client_result", "tool"]);
  });
});

describe("toolCallOutcome of a flagged failure", () => {
  const outcome = (stored: unknown) => {
    const [item] = transcriptItems(
      [call("1", "c1", "bash"), response("2", "c1", true, { response: stored })],
      [],
      { running: false },
    );
    return toolCallOutcome(item as ToolCallItem);
  };
  const mcp = (text: string) => ({ content: [{ type: "text", text }], details: {} });

  it("reads the message of a run's MCP result as it reads a chat's text", () => {
    expect(outcome("boom")).toEqual({ output: undefined, error: "boom" });
    expect(outcome(mcp("no such file\n\nCommand exited with code 1"))).toEqual({
      output: undefined,
      error: "no such file\n\nCommand exited with code 1",
    });
    expect(outcome(mcp('{"detail":"Refusé"}')).error).toBe("Refusé");
  });

  it("shows what a failure answered when nothing in it reads as a message", () => {
    expect(outcome(mcp('{"rows":3}'))).toEqual({ output: { rows: 3 } });
  });
});

describe("toolCallOutcome of an api_call", () => {
  it("shows the HTTP status beside a JSON body", () => {
    const stored = {
      content: [
        { type: "text", text: "[api_call status=404]" },
        { type: "text", text: '{"message":"Not Found"}' },
      ],
    };
    const [item] = transcriptItems(
      [call("1", "c1", "api_call"), response("2", "c1", false, { response: stored })],
      [],
      { running: false },
    );
    expect(toolCallOutcome(item as ToolCallItem)).toEqual({
      output: '[api_call status=404]\n{\n  "message": "Not Found"\n}',
    });
  });
});

describe("filters, search, counts, text", () => {
  const items = transcriptItems(
    [
      user("1", "Find the invoice"),
      call("2", "c1", "search"),
      response("3", "c1", true),
      step("4", "warning", "warn", { message: "slow", code: "slow_tool" }),
      step("5", "error", "error", { message: "quota", error_category: "rate_limited" }),
      step("6", "file_published", "info", { name: "report.pdf" }),
      // While the run goes, the platform's record of a launch is no line: no filter, search, count
      // or copy finds it.
      step("7", "run_launched", "info", {
        tool_call_id: "c9",
        runId: "run_launched9",
        spaceId: "spc_1",
        packageId: "@acme/digest",
      }),
    ],
    [],
    { running: true },
  );

  it("keeps the items of a kind, any of several, and every item without a filter", () => {
    const keep = (filters: Parameters<typeof filterTranscriptItems>[1]["filters"], query = "") =>
      filterTranscriptItems(items, { filters, query, locale: "en", t }).map((item) => item.id);
    expect(keep([])).toHaveLength(items.length);
    expect(keep(["messages"])).toEqual(["1"]);
    expect(keep(["tools"])).toEqual(["2:0"]);
    expect(keep(["errors"])).toEqual(["2:0", "5"]);
    expect(keep(["warnings", "steps"])).toEqual(["4", "5", "6"]);
    expect(keep([], "invoice")).toEqual(["1"]);
    expect(keep([], "report.pdf")).toEqual(["6"]);
    expect(keep([], "slow_tool")).toEqual(["4"]);
    expect(keep(["steps"], "quota")).toEqual(["5"]);
    expect(keep([], "run_launched")).toEqual([]);
  });

  describe("a search of what lines hold", () => {
    const mcp = (text: string) => ({ content: [{ type: "text", text }] });
    const held = transcriptItems(
      [
        {
          id: "0",
          turn_id: "trn_1",
          kind: "message",
          role: "system",
          parts: [{ type: "text", content: "Always answer in verse." }],
        },
        user("1", "Find the Oslo invoice"),
        assistant("2", [{ type: "reasoning", content: "**Search first**\n\nThen the archive." }]),
        call("3", "c1", "lookup_tool"),
        response("4", "c1", false, { response: mcp('{"city":"Oslo","total":42}') }),
        call("5", "c2", "lookup_tool"),
        response("6", "c2", true, { response: "Quota exhausted" }),
        call("7", "c3", "start_run"),
        response("8", "c3", false, { response: mcp('{"id":"run_9","result":"Bergen"}') }),
        step("9", "warning", "warn", { message: "slow", code: "slow_tool" }),
      ],
      [],
      { running: false },
    );
    const search = (query: string) => ({ query, locale: "en", t });
    const kept = (query: string) =>
      filterTranscriptItems(held, { filters: [], ...search(query) }).map((item) => item.id);
    const inside = (query: string) =>
      held.filter((item) => foundInside(item, search(query))).map((item) => item.id);

    it("reads what a tool answered, in any case, and why it failed", () => {
      expect(kept("oslo")).toEqual(["1", "3:0"]);
      expect(kept("quota exhausted")).toEqual(["5:0"]);
      expect(kept("bergen")).toEqual(["7:0"]);
    });

    it("says which lines hold it: not those that say it", () => {
      expect(inside("oslo")).toEqual(["1", "3:0"]);
      expect(inside("quota exhausted")).toEqual(["5:0"]);
      expect(inside('"q":"c1"')).toEqual(["3:0"]);
      expect(inside("verse")).toEqual(["0"]);
      expect(inside("archive")).toEqual(["2:0"]);
      expect(inside("search first")).toEqual([]);
      expect(kept("lookup_tool")).toEqual(["3:0", "5:0"]);
      expect(inside("lookup_tool")).toEqual([]);
      expect(inside("")).toEqual([]);
    });

    it("says it of a step and of what the run was given to read, never of a run's line", () => {
      expect([kept("bergen"), inside("bergen")]).toEqual([["7:0"], []]);
      expect([kept("slow_tool"), inside("slow_tool")]).toEqual([["9"], ["9"]]);
    });

    it("reads a stored response once, however many keystrokes follow", () => {
      let reads = 0;
      const stored = {
        get content() {
          reads += 1;
          return [{ type: "text", text: "Oslo" }];
        },
      };
      const entries = [
        call("1", "c1", "lookup_tool"),
        response("2", "c1", false, { response: stored }),
      ];
      const find = (query: string) =>
        filterTranscriptItems(transcriptItems(entries, [], { running: false }), {
          filters: [],
          ...search(query),
        }).length;
      expect(find("os")).toBe(1);
      const first = reads;
      expect([find("osl"), find("bergen")]).toEqual([1, 0]);
      expect(reads).toBe(first);
    });
  });

  it("counts each filter", () => {
    expect(transcriptCounts(items)).toEqual({
      messages: 1,
      tools: 1,
      steps: 3,
      warnings: 1,
      errors: 2,
    });
  });

  it("says which child runs ended, and how", () => {
    const ended = step("1", "child_run_ended", "info", {
      message: "A child run you launched…",
      runs: [
        { id: "run_a", packageId: "@acme/summary", status: "success" },
        { id: "run_b", packageId: null, status: "failed" },
        { id: "run_c", packageId: "@inline/r-1", name: "Aides 2026", status: "success" },
      ],
      living: 0,
    });
    expect(stepText(ended as StepItem["step"], t)).toEqual({
      label:
        "@acme/summary · common:status.success, run_b · common:status.failed, Aides 2026 · common:status.success",
    });
  });

  it("says of which child run an alert is, and why", () => {
    const alert = (data: Record<string, unknown>) =>
      stepText(step("1", "child_run_alert", "warn", data) as StepItem["step"], t);
    const run = { id: "run_a", packageId: "@acme/summary", name: "Audit", status: "running" };
    expect(alert({ message: "A child run…", reason: "silent", run })).toEqual({
      label: "transcript.step.child_run_alert",
      detail: "Audit · transcript.step.child_run_alert.silent",
    });
    expect(alert({ reason: "deadline", run: { ...run, name: null } }).detail).toBe(
      "@acme/summary · transcript.step.child_run_alert.deadline",
    );
    // A reason this version does not know names the run alone.
    expect(alert({ reason: "later", run }).detail).toBe("Audit");
  });

  it("says which runs woke a conversation, a `reprompt` with no such reason staying one", () => {
    const woken = step("1", "reprompt", "info", {
      text: "A run you launched ended…",
      reason: "runs_ended",
      runs: [{ id: "run_a", packageId: "@acme/summary", status: "success" }],
    });
    expect(stepText(woken as StepItem["step"], t)).toEqual({
      label: "@acme/summary · common:status.success",
    });
    const reprompt = step("2", "reprompt", "info", {
      text: "Final step.",
      reason: "tool_step_budget",
    });
    expect(stepText(reprompt as StepItem["step"], t).label).toBe("transcript.step.reprompt");
  });

  it("says that the answer to a proposed change of settings opened the turn", () => {
    const answered = step("1", "reprompt", "info", { text: "…", reason: "proposal_answered" });
    expect(stepText(answered as StepItem["step"], t)).toEqual({
      label: "transcript.step.reprompt.proposal_answered",
    });
  });

  it("says a step as the run stored it", () => {
    const [, , warning, error, file] = items as StepItem[];
    expect(stepText(warning!.step, t)).toEqual({
      label: "transcript.step.warning",
      detail: "slow",
    });
    expect(stepText(error!.step, t)).toEqual({
      label: "transcript.step.error",
      detail: "transcript.error_category.rate_limited · quota",
    });
    expect(stepText(file!.step, t)).toEqual({
      label: "transcript.step.file_published",
      detail: "report.pdf",
    });
    expect(
      stepText(
        {
          id: "9",
          turn_id: "trn_1",
          kind: "step",
          type: "compaction",
          level: "info",
          data: { summary: "x" },
        },
        t,
      ),
    ).toEqual({ label: "transcript.step.compaction" });
  });

  it("says that an output was recorded, and nothing of what it holds", () => {
    const output = step("9", "output", "info", { output: { message: "a", total: 42 } });
    expect(stepText(output as StepItem["step"], t)).toEqual({ label: "transcript.step.output" });
  });

  it("words the warnings it knows, whatever message they hold", () => {
    const warning = (data: Record<string, unknown>) =>
      stepText(step("9", "warning", "warn", data) as StepItem["step"], t).detail;
    for (const code of ["appstrate_tools_not_given", "appstrate_tools_unavailable"]) {
      expect(warning({ code, message: "m" })).toBe(`transcript.step.warning.${code}`);
    }
    expect(warning({ code: "model_fallback", message: "m" })).toBe(
      "transcript.step.warning.model_fallback",
    );
    expect(warning({ code: "events_lost", message: "m", count: 3 })).toBe(
      "transcript.step.warning.events_lost:3",
    );
    expect(warning({ code: "another_warning", message: "m" })).toBe("m");
  });

  it("keeps an error code it has no sentence for, and tells a deadline's nudge from its cut", () => {
    const step = (type: string, data: Record<string, unknown>, level = "warn") =>
      ({ id: "9", turn_id: "trn_1", kind: "step", type, level, data }) as never;
    expect(stepText(step("error", { code: "weird_code", message: "m" }, "error"), t).detail).toBe(
      "weird_code · m",
    );
    expect(stepText(step("deadline", { message: "m", fraction: 0.5 }), t).label).toBe(
      "transcript.step.deadline",
    );
    expect(stepText(step("deadline", { message: "m", fraction: 0.5 }), t).detail).toBe("m");
    // The cut is worded by the reader, whatever sentence its record holds.
    for (const data of [{ deadline_ms: 600_000 }, { message: "m", deadline_ms: 600_000 }]) {
      expect(stepText(step("deadline", data), t)).toEqual({
        label: "transcript.step.deadline_cut",
        detail: "transcript.step.deadline_cut.detail",
      });
    }
  });

  it("copies the transcript as text, one paragraph per item", () => {
    const text = transcriptAsText(items, t);
    expect(text.split("\n\n")).toHaveLength(items.length);
    expect(itemAsText(items[0]!, t)).toBe("[user] Find the invoice");
    expect(itemAsText(items[1]!, t)).toContain("[tool:error]");
    expect(itemAsText(items[1]!, t)).toContain("→ boom");
  });
});
