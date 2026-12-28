// SPDX-License-Identifier: Apache-2.0

/**
 * The projection of a transcript onto a response's output: what the stream says of a message as it
 * is written must be what its stored entry says of it, whatever is lost, late or abandoned between.
 */

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry, TranscriptLiveFrame } from "@appstrate/core/transcript";
import { projectOutput, runOfItem } from "../../../../src/services/responses/items.ts";
import type { PendingCall } from "../../../../src/services/client-tool-results.ts";
import type { OutputEvent, OutputItem } from "../../../../src/services/responses/schema.ts";

let nextId = 0;
const entry = (body: Record<string, unknown>) =>
  ({ id: String(++nextId), turn_id: "t", kind: "message", ...body }) as unknown as TranscriptEntry;
const wrote = (message: string | undefined, parts: unknown[], finish_reason = "stop") =>
  entry({ role: "assistant", parts, finish_reason, ...(message ? { message } : {}) });
const text = (content: string) => ({ type: "text", content });
const call = (id: string, name: string, args: unknown = {}) => ({
  type: "tool_call",
  id,
  name,
  arguments: args,
});
const answered = (id: string, response: unknown, is_error?: true) =>
  entry({
    role: "tool",
    parts: [{ type: "tool_call_response", id, response, ...(is_error ? { is_error } : {}) }],
  });
const delta = (message: string, seq: number, piece: string, index = 0, type = "text") =>
  ({
    event: "delta",
    data: { turn_id: "t", message, seq, type, index, delta: piece },
  }) as TranscriptLiveFrame;
const settled = (message: string): TranscriptLiveFrame => ({
  event: "settled",
  data: { turn_id: "t", message },
});

/** What a client assembles from the events: the items done, and each text from its deltas. */
function assemble(events: OutputEvent[]) {
  const open = new Map<string, string>();
  const items: OutputItem[] = [];
  const indexes: number[] = [];
  for (const event of events) {
    if (event.type === "response.output_item.added") indexes.push(event.output_index);
    if (event.type === "response.content_part.added") open.set(event.item_id, "");
    if (event.type === "response.output_text.delta") {
      open.set(event.item_id, open.get(event.item_id)! + event.delta);
    }
    if (event.type === "response.output_text.done") {
      expect(open.get(event.item_id)).toBe(event.text);
    }
    if (event.type === "response.output_item.done") items.push(event.item);
  }
  // Each item takes the next place, announced once.
  expect(indexes).toEqual(indexes.map((_, i) => i));
  return items;
}

/** Plays `steps` as a stream, then checks that a read of the entries alone gives the same output. */
function play(
  steps: (TranscriptEntry | TranscriptLiveFrame)[],
  result?: unknown,
  handedOver: PendingCall[] = [],
) {
  const events: OutputEvent[] = [];
  const streamed = projectOutput("run_1", (event) => events.push(event));
  const read = projectOutput("run_1");
  for (const step of steps) {
    if ("event" in step) streamed.live(step);
    else {
      streamed.entry(step);
      read.entry(step);
    }
  }
  streamed.finish(result, handedOver);
  read.finish(result, handedOver);
  expect(streamed.output()).toEqual(read.output());
  const done = assemble(events);
  for (const item of read.output()) expect(done).toContainEqual(item);
  return { events, output: read.output(), done };
}

const contents = (output: OutputItem[]) =>
  output.map((item) => (item.type === "message" ? item.content[0]!.text : item.name));

describe("a response's output", () => {
  it("is each text, then each tool call, in the order they were written", () => {
    const { output } = play([
      entry({ role: "system", parts: [text("the prompt")] }),
      entry({ role: "user", parts: [text("the task")] }),
      wrote("m1", [
        { type: "reasoning", content: "a thought" },
        text("Let me look."),
        call("c1", "gmail__search", { q: "x" }),
      ]),
      entry({ kind: "step", step: "warning", data: {} }),
      answered("c1", {
        content: [
          { type: "text", text: "two" },
          { type: "text", text: "mails" },
        ],
      }),
      wrote("m2", [text("Two mails.")]),
    ]);
    expect(output).toEqual([
      expect.objectContaining({ id: "msg_run_1_m1_0", type: "message", status: "completed" }),
      {
        type: "mcp_call",
        id: expect.stringMatching(/^mcp_run_1_\d+_2$/),
        server_label: "gmail",
        name: "search",
        arguments: '{"q":"x"}',
        status: "completed",
        output: "two\nmails",
        error: null,
        approval_request_id: null,
      },
      expect.objectContaining({ id: "msg_run_1_m2_0" }),
    ]);
    expect(contents(output)).toEqual(["Let me look.", "search", "Two mails."]);
    expect(JSON.stringify(output)).not.toMatch(/thought|prompt|task/);
  });

  it("says how a tool call failed, or that the run ended before it did", () => {
    const { output } = play([
      wrote("m1", [call("c1", "a__b"), call("c2", "a__b")], "tool_call"),
      answered("c1", { content: [{ type: "text", text: "no access" }] }, true),
    ]);
    expect(output).toEqual([
      expect.objectContaining({
        status: "failed",
        output: null,
        error: { type: "mcp_tool_execution_error", content: "no access" },
      }),
      expect.objectContaining({ status: "incomplete", output: null, error: null }),
    ]);
  });

  it("gives a result that is no text as its JSON", () => {
    const { output } = play([
      wrote("m1", [call("c1", "a__b"), call("c2", "plain")], "tool_call"),
      answered("c1", { rows: [1] }),
      answered("c2", "as is"),
    ]);
    expect(output).toMatchObject([
      { output: '{"rows":[1]}' },
      { output: "as is", server_label: "appstrate", name: "plain" },
    ]);
  });

  it("marks the message the model could not finish", () => {
    const { output } = play([wrote("m1", [text("Half a sen")], "length")]);
    expect(output).toMatchObject([{ status: "incomplete" }]);
  });

  it("ends with the output the run delivered", () => {
    const { output } = play([wrote("m1", [text("Done.")])], { output: { n: 1 } });
    expect(output.at(-1)).toMatchObject({
      id: "msg_run_1",
      type: "message",
      status: "completed",
      content: [{ text: '{"n":1}' }],
    });
    expect(play([wrote("m1", [text("Done.")])], {}).output).toHaveLength(1);
    expect(play([wrote("m1", [text("Done.")])], null).output).toHaveLength(1);
  });
});

describe("a text as it is written", () => {
  /** The pieces of text the events bring, in order. */
  const sent = (events: OutputEvent[]) =>
    events.flatMap((event) => (event.type === "response.output_text.delta" ? [event.delta] : []));

  it("is sent piece by piece, and what no piece brought with the stored message", () => {
    const { events } = play([
      delta("m1", 1, "Hel"),
      delta("m1", 2, "lo"),
      // The end of the message was never broadcast.
      wrote("m1", [text("Hello there.")]),
    ]);
    expect(sent(events)).toEqual(["Hel", "lo", " there."]);
  });

  it("is sent once when a snapshot repeats what was sent", () => {
    const snapshot = (seq: number, content: string): TranscriptLiveFrame => ({
      event: "partial",
      data: {
        turn_id: "t",
        message: "m1",
        seq,
        parts: [{ index: 0, type: "text", content }],
      },
    });
    const { events } = play([
      snapshot(2, "Hello"),
      delta("m1", 3, " th"),
      snapshot(2, "Hello"),
      delta("m1", 3, " th"),
      snapshot(4, "Hello there"),
      wrote("m1", [text("Hello there")]),
    ]);
    expect(sent(events)).toEqual(["Hello", " th", "ere"]);
  });

  it("waits for its place behind a tool call, which has none before it is stored", () => {
    const events: OutputEvent[] = [];
    const projection = projectOutput("run_1", (event) => events.push(event));
    projection.live(delta("m1", 1, "Before", 0));
    projection.live(delta("m1", 2, "{}", 1, "tool_call"));
    projection.live(delta("m1", 3, "After", 2));
    expect(events.filter((event) => event.type === "response.output_item.added")).toHaveLength(1);
    projection.entry(wrote("m1", [text("Before"), call("c1", "a__b"), text("After")]));
    expect(contents(projection.output())).toEqual(["Before", "b", "After"]);
    assemble(events);
  });

  it("is dropped from the output when its message is abandoned, the next one following", () => {
    const { output, done } = play([
      delta("m1", 1, "A first try"),
      settled("m1"),
      delta("m2", 1, "The ans"),
      wrote("m2", [text("The answer")]),
    ]);
    expect(contents(output)).toEqual(["The answer"]);
    expect(done).toMatchObject([{ status: "incomplete" }, { status: "completed" }]);
  });

  it("is dropped too when nothing says that its message was abandoned", () => {
    const { output } = play([
      delta("m1", 1, "A first try"),
      delta("m2", 1, "The ans"),
      wrote("m2", [text("The answer")]),
    ]);
    expect(contents(output)).toEqual(["The answer"]);
    expect(play([delta("m1", 1, "Never stored")]).output).toEqual([]);
  });

  it("leaves its place, once a later message is stored, to the one after", () => {
    const events: OutputEvent[] = [];
    const projection = projectOutput("run_1", (event) => events.push(event));
    projection.live(delta("m1", 1, "Never stored"));
    projection.live(delta("m2", 1, "Second."));
    projection.entry(wrote("m2", [text("Second.")]));
    projection.live(delta("m3", 1, "Third"));
    expect(sent(events)).toEqual(["Never stored", "Second.", "Third"]);
  });

  it("is whole when it began before the message ahead of it was stored", () => {
    const { events, output } = play([
      delta("m1", 1, "First."),
      delta("m2", 1, "Sec"),
      wrote("m1", [text("First.")]),
      delta("m2", 2, "ond."),
      wrote("m2", [text("Second.")]),
    ]);
    expect(sent(events)).toEqual(["First.", "Sec", "ond."]);
    expect(contents(output)).toEqual(["First.", "Second."]);
  });

  it("keeps the stored text where it is not the one that was sent", () => {
    const events: OutputEvent[] = [];
    const projection = projectOutput("run_1", (event) => events.push(event));
    projection.live(delta("m1", 1, "A long text"));
    projection.entry(wrote("m1", [text("A lo[cut]")]));
    expect(contents(projection.output())).toEqual(["A lo[cut]"]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "response.output_text.done", text: "A lo[cut]" }),
    );
  });

  it("gives a message stored without its live key an id of its own", () => {
    const { output } = play([wrote(undefined, [text("One"), text("Two")])]);
    expect(new Set(output.map((item) => item.id)).size).toBe(2);
  });
});

describe("a call to a tool of the application", () => {
  const asked = (id: string) => ({ ...call(id, "ask", { q: 1 }), client: true });

  it("is no item while nothing says that it was handed over, nor is its refusal", () => {
    const { events, output } = play([
      wrote("m1", [text("Asking."), asked("c1")], "tool_call"),
      answered("c1", "Invalid arguments", true),
      wrote("m2", [text("Sorry.")]),
    ]);
    expect(output.map(({ type }) => type)).toEqual(["message", "message"]);
    expect(events.some(({ type }) => type.includes("call"))).toBe(false);
  });

  it("is no item either when it is the agent's question, until it was handed over", () => {
    const question = { ...call("q1", "ask_user", { questions: [] }), question: true };
    const entries = [wrote("m1", [question, text("Asking.")], "tool_call")];
    expect(play(entries).output.map(({ type }) => type)).toEqual(["message"]);
    expect(
      play(entries, undefined, [{ id: "q1", name: "ask_user", arguments: { questions: [] } }])
        .output,
    ).toMatchObject([{ type: "message" }, { type: "function_call", call_id: "q1" }]);
  });

  it("is an item after all the others once it was handed over, its arguments in one piece", () => {
    const { events, output } = play(
      [wrote("m1", [asked("c1"), text("Asking."), asked("c2")], "tool_call")],
      { output: { n: 1 } },
      [
        { id: "c1", name: "ask", arguments: { q: 1 } },
        { id: "c2", name: "ask", arguments: undefined },
      ],
    );
    expect(output.slice(0, 2).map(({ type }) => type)).toEqual(["message", "message"]);
    expect(output.slice(2)).toEqual(
      [
        ["c1", '{"q":1}'],
        ["c2", "{}"],
      ].map(([call_id, args], rank) => ({
        type: "function_call",
        id: `fc_run_1_${rank}`,
        call_id: call_id!,
        name: "ask",
        arguments: args!,
        status: "completed",
      })),
    );
    expect(events.slice(-8, -4)).toEqual([
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { ...output[2]!, arguments: "", status: "in_progress" } as OutputItem,
      },
      {
        type: "response.function_call_arguments.delta",
        output_index: 2,
        item_id: "fc_run_1_0",
        delta: '{"q":1}',
      },
      {
        type: "response.function_call_arguments.done",
        output_index: 2,
        item_id: "fc_run_1_0",
        arguments: '{"q":1}',
      },
      { type: "response.output_item.done", output_index: 2, item: output[2]! },
    ]);
    expect(runOfItem(output[2]!.id)).toBe("run_1");
  });
});
