// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  activityCounts,
  activityFacts,
  activityRunning,
  activityStep,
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
    expect(drawn(items)).toEqual(["2", "activity:tool:c2"]);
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
    expect(drawn(items)).toEqual(["activity:tool:c1", "3", "activity:tool:c2"]);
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
    expect(blocks([running], true)).toEqual(["activity:tool:c1"]);
    expect(blocks([running, response("3", "c1", true)])).toEqual(["activity:tool:c1"]);
  });

  it("is a frame when the tool is the application's own", () => {
    const own = assistant("1", [
      { type: "tool_call", id: "c1", name: "output", arguments: {}, client: true },
    ]);
    expect(blocks([own, response("2", "c1")])).toEqual(["tool:c1"]);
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
      "activity:tool:c2",
    ]);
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
      "tool:tool:c1",
      "reasoning:live:m:0",
      "message:live:m:3",
      "preparing:tool:c2",
    ]);
    expect(items[3]).toEqual({ kind: "preparing", id: "tool:c2", entryId: null, count: 2 });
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

  it("are a step of the activity in hand, which keeps its id once they are stored", () => {
    const [before] = transcriptBlocks(
      transcriptItems([], writing(c("c1"), c("c2")), { running: true }),
    ) as [ActivityBlock];
    const [after] = transcriptBlocks(
      transcriptItems([call("1", "c1", "search"), call("2", "c2", "search")], [], {
        running: true,
      }),
    ) as [ActivityBlock];
    expect(before.items.map((item) => item.kind)).toEqual(["preparing"]);
    expect(after.id).toBe(before.id);
    expect(activityRunning(before.items)).toBe(true);
    expect(activityStep(before.items, t)).toEqual({ label: "tool.preparing:2" });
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
    expect(items).toEqual([{ kind: "preparing", id: "tool:c2", entryId: null, count: 1 }]);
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

  it("is nowhere while it waits for a run, an answer or an external tool", () => {
    expect(at([call("1", "r", "start_run")])).toBe("none");
    expect(at([asks])).toBe("none");
    expect(at([asks, response("10", "q")])).toBe("none");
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
    expect(blocks.map((block) => block.id)).toEqual(["activity:tool:a", "8", "9"]);
    expect((blocks[0] as ActivityBlock).items.map((item) => item.id)).toEqual(["tool:a", "tool:b"]);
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
    expect([...openBlocks(blocks, { ...settled, focusItemId: "tool:a" })]).toEqual([activity]);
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
    expect(items.map((item) => item.id)).toEqual([
      "3",
      "client_result:c1",
      "client_result:c2",
      "4",
      "tool:c1",
    ]);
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
    expect(found("ask_question")).toEqual(["client_result:c1", "client_result:c2"]);
    expect(found("blue")).toEqual(["client_result:c1"]);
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
      // The platform's record of a launch is no line: no filter, search, count or copy finds it.
      step("7", "run_launched", "info", {
        tool_call_id: "c9",
        runId: "run_launched9",
        spaceId: "spc_1",
        packageId: "@acme/digest",
      }),
    ],
    [],
    { running: false },
  );

  it("keeps the items of a kind, any of several, and every item without a filter", () => {
    const keep = (filters: Parameters<typeof filterTranscriptItems>[1]["filters"], query = "") =>
      filterTranscriptItems(items, { filters, query, locale: "en", t }).map((item) => item.id);
    expect(keep([])).toHaveLength(items.length);
    expect(keep(["messages"])).toEqual(["1"]);
    expect(keep(["tools"])).toEqual(["tool:c1"]);
    expect(keep(["errors"])).toEqual(["tool:c1", "5"]);
    expect(keep(["warnings", "steps"])).toEqual(["4", "5", "6"]);
    expect(keep([], "invoice")).toEqual(["1"]);
    expect(keep([], "report.pdf")).toEqual(["6"]);
    expect(keep([], "slow_tool")).toEqual(["4"]);
    expect(keep(["steps"], "quota")).toEqual(["5"]);
    expect(keep([], "run_launched")).toEqual([]);
  });

  describe("a search of what lines hold folded", () => {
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
      expect(kept("oslo")).toEqual(["1", "tool:c1"]);
      expect(kept("quota exhausted")).toEqual(["tool:c2"]);
      expect(kept("bergen")).toEqual(["tool:c3"]);
    });

    it("says which lines are to open to show it: not those that say it", () => {
      expect(inside("oslo")).toEqual(["tool:c1"]);
      expect(inside("quota exhausted")).toEqual(["tool:c2"]);
      expect(inside('"q":"c1"')).toEqual(["tool:c1"]);
      expect(inside("verse")).toEqual(["0"]);
      expect(inside("archive")).toEqual(["2:0"]);
      expect(inside("search first")).toEqual([]);
      expect(kept("lookup_tool")).toEqual(["tool:c1", "tool:c2"]);
      expect(inside("lookup_tool")).toEqual([]);
      expect(inside("")).toEqual([]);
    });

    it("opens neither a run, which shows its own work, nor a step, which holds nothing", () => {
      expect([kept("bergen"), inside("bergen")]).toEqual([["tool:c3"], []]);
      expect([kept("slow_tool"), inside("slow_tool")]).toEqual([["9"], []]);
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
