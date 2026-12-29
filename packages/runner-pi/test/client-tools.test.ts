// SPDX-License-Identifier: Apache-2.0

/**
 * The calling application's tools: a valid call is handed over, which ends the run as a success
 * with the call recorded and no response to it. The question to the person is handed over the same
 * way, and ends it as `input_required`. The refusal while a child run lives is in
 * `child-runs.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { ClientTool } from "@appstrate/core/client-tools";
import {
  TRANSCRIPT_ENTRY_BYTE_LIMIT,
  type QuestionAskedStepData,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { ExecutionContext } from "@appstrate/afps-runtime/types";
import type { LoopEnding, PiRunnerOptions } from "../src/pi-runner.ts";
import type { ExtensionFactory } from "../src/pi-sdk.ts";
import {
  sentMessages,
  sentOpening,
  wireResponse,
  type WireAnswer,
  type WireCall,
} from "./wire-answers.ts";
import {
  createCaptureSink,
  entriesOf,
  holdTimers,
  offeredTools,
  runAgainstStub,
  stepsOf,
  stubGatewayModel,
} from "./helpers.ts";

const ASK: ClientTool = {
  name: "ask_question",
  description: "Asks the user a question.",
  parameters: {
    type: "object",
    properties: { question: { type: "string" }, choices: { type: "number" } },
    required: ["question"],
  },
};
const OPEN: ClientTool = { name: "open_page", parameters: { type: "object", properties: {} } };

const ask = (id: string, args: unknown = { question: "Which one?" }): WireCall => ({
  id,
  name: "ask_question",
  arguments: args,
});
const open = (id: string): WireCall => ({ id, name: "open_page", arguments: {} });
/** The tool that asks the person, and a call of it. */
const QUESTION: ClientTool = {
  name: "ask_user",
  description: "Asks the person.",
  parameters: {
    type: "object",
    properties: { question: { type: "string", maxLength: 20 } },
    required: ["question"],
  },
};
const question = (id: string, text = "Which one?"): WireCall => ({
  id,
  name: "ask_user",
  arguments: { question: text },
});
const search = (id: string): WireCall => ({ id, name: "search", arguments: {} });

/** An agent's own tool, which ends after the calls made beside it, `during` once it runs. */
const searchTool =
  (during: () => void = () => {}): ExtensionFactory =>
  (pi) => {
    pi.registerTool({
      name: "search",
      label: "search",
      description: "Searches.",
      parameters: { type: "object", properties: {} },
      async execute(_id, _args, signal) {
        during();
        await Bun.sleep(30);
        signal?.throwIfAborted();
        return { content: [{ type: "text", text: "Found." }], details: undefined };
      },
    });
  };

/** A run whose model gives `answers`, and nothing past them. */
async function run(
  answers: WireAnswer[],
  runner: Partial<Omit<PiRunnerOptions, "model">> = {},
  context: Partial<ExecutionContext> = {},
  signal?: AbortSignal,
  eventSink = createCaptureSink(),
) {
  const queue = [...answers];
  const { requests, sink } = await runAgainstStub({
    model: stubGatewayModel("openai-completions"),
    respond: () => {
      const answer = queue.shift();
      return answer
        ? wireResponse("openai-completions", answer)
        : new Response("no answer left", { status: 400 });
    },
    runner: {
      noWorkspace: true,
      modelRetry: false,
      extensionFactories: [searchTool()],
      clientTools: [ASK, OPEN],
      ...runner,
    },
    context,
    sink: eventSink,
    ...(signal ? { signal } : {}),
  });
  return { requests, sink, entries: entriesOf(sink.events), result: sink.finalized };
}

const USAGE = {
  input_tokens: 100,
  output_tokens: 5,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};

const kinds = (entries: readonly TranscriptEntryBody[]) =>
  entries.map((entry) => (entry.kind === "step" ? entry.type : entry.role));

/** Each response recorded: the call it answers, and whether it is an error. */
const responses = (entries: readonly TranscriptEntryBody[]) =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "tool"
      ? entry.parts.map(({ id, is_error }) => ({ id, is_error }))
      : [],
  );

const callParts = (entries: readonly TranscriptEntryBody[]) =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "assistant"
      ? entry.parts.filter((part) => part.type === "tool_call")
      : [],
  );

describe("a call handed over", () => {
  it("ends the run as a success, the call recorded without a response", async () => {
    const { requests, sink, entries, result } = await run([{ calls: [ask("call_a")] }]);
    expect(requests).toHaveLength(1);
    expect(entries).toEqual([
      { kind: "message", role: "system", parts: [{ type: "text", content: "Answer briefly." }] },
      { kind: "message", role: "user", parts: [{ type: "text", content: "Say done." }] },
      { kind: "step", type: "runtime_ready", level: "info", data: expect.any(Object) },
      {
        kind: "message",
        role: "assistant",
        parts: [
          {
            type: "tool_call",
            id: "call_a",
            name: "ask_question",
            arguments: { question: "Which one?" },
            client: true,
          },
        ],
        finish_reason: "tool_call",
        model: "gateway-model",
        usage: USAGE,
        time_to_first_token_ms: expect.any(Number),
        latency_ms: expect.any(Number),
        context_window: expect.any(Number),
      },
    ]);
    expect(result).toMatchObject({
      status: "success",
      handedOver: true,
      output: null,
      usage: USAGE,
    });
    expect(result).not.toHaveProperty("error");
    expect(sink.finalizeCalls).toBe(1);
    expect(sink.events.at(-1)).toMatchObject({
      type: "appstrate.metric",
      usage: USAGE,
    });
  });

  it("can be one of several", async () => {
    const { requests, entries, result } = await run([{ calls: [ask("call_a"), open("call_b")] }]);
    expect(requests).toHaveLength(1);
    expect(callParts(entries)).toMatchObject([
      { id: "call_a", client: true },
      { id: "call_b", client: true },
    ]);
    expect(responses(entries)).toEqual([]);
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it.each<[string, unknown, unknown]>([
    ["null where text or null is", { oneOf: [{ type: "string" }, { type: "null" }] }, null],
    ["a number where text or a number is", { oneOf: [{ type: "string" }, { type: "number" }] }, 5],
    ["an empty text where all but null is", { not: { type: "null" } }, ""],
  ])("takes every value its schema accepts: %s", async (_case, value, given) => {
    const { requests, entries, result } = await run(
      [{ calls: [ask("call_a", { value: given })] }],
      {
        clientTools: [
          { ...ASK, parameters: { type: "object", properties: { value }, required: ["value"] } },
        ],
      },
    );
    expect(requests).toHaveLength(1);
    expect(callParts(entries)).toMatchObject([{ arguments: { value: given } }]);
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("is judged by its own schema, whatever `$id` another tool's has", async () => {
    const parameters = (type: string) => ({
      $id: "https://example.com/arguments",
      type: "object",
      properties: { value: { type } },
    });
    const { requests, entries, result } = await run(
      [{ calls: [ask("call_a", { value: "x" }), { ...open("call_b"), arguments: { value: 1 } }] }],
      {
        clientTools: [
          { ...ASK, parameters: parameters("string") },
          { ...OPEN, parameters: parameters("number") },
        ],
      },
    );
    expect(requests).toHaveLength(1);
    expect(responses(entries)).toEqual([]);
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("keeps its arguments whole, past the budget of a call to the agent's own tools", async () => {
    const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
    const args = { question: "é".repeat(5_000), image };
    const { entries, result } = await run([
      { calls: [ask("call_a", args), { ...search("call_b"), arguments: args }] },
    ]);
    const [handed, own] = callParts(entries);
    expect(handed?.arguments).toEqual(args);
    expect(own?.arguments).toMatchObject({ __truncated: true });
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("lets the agent's own calls beside it run to their end", async () => {
    const { requests, entries, result } = await run([
      { text: "One moment.", calls: [ask("call_a"), search("call_b"), open("call_c")] },
    ]);
    expect(requests).toHaveLength(1);
    expect(kinds(entries)).toEqual(["system", "user", "runtime_ready", "assistant", "tool"]);
    expect(responses(entries)).toEqual([{ id: "call_b", is_error: false }]);
    expect(callParts(entries)[1]).not.toHaveProperty("client");
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("records nothing of a message queued meanwhile, which no model reads", async () => {
    const timers = holdTimers();
    try {
      const { requests, sink, result } = await run(
        [{ calls: [ask("call_a"), search("call_b")] }],
        { extensionFactories: [searchTool(() => timers.fire(750_000))] },
        { timeoutSeconds: 1_000 },
      );
      expect(requests).toHaveLength(1);
      expect(stepsOf(sink.events, "deadline")).toEqual([]);
      expect(result).toMatchObject({ status: "success", handedOver: true });
    } finally {
      timers.restore();
    }
  });
});

describe("a call not handed over", () => {
  it.each([
    ["an argument missing", { choices: 2 }, "question"],
    ["an argument Pi alone would coerce", { question: "Which?", choices: "2" }, "exact types"],
  ])("goes back to the model as an error: %s", async (_case, args, said) => {
    const { requests, entries, result } = await run([
      { calls: [ask("call_a", args)] },
      { calls: [ask("call_b")] },
    ]);
    expect(requests).toHaveLength(2);
    expect(sentMessages(requests[1]!.body).at(-1)).toContain(said);
    expect(callParts(entries)).toMatchObject([
      { id: "call_a", arguments: args, client: true },
      { id: "call_b", client: true },
    ]);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: true }]);
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("says each value its schema refuses, and where", async () => {
    const { requests } = await run([
      { calls: [ask("call_a", { choices: "2" })] },
      { text: "Never mind." },
    ]);
    const said = sentMessages(requests[1]!.body).at(-1);
    expect(said).toContain("/question: missing");
    expect(said).toContain("/choices: expected number");
  });

  const HALF = TRANSCRIPT_ENTRY_BYTE_LIMIT / 2;
  it.each([
    ["alone", [ask("call_a", { question: "x".repeat(2 * HALF) })]],
    [
      "with those beside it",
      ["call_a", "call_b"].map((id) => ask(id, { question: "x".repeat(HALF) })),
    ],
  ])("is one too large to be stored whole, %s", async (_case, calls) => {
    const { requests, entries, result } = await run([{ calls }, { calls: [ask("call_c")] }]);
    expect(requests).toHaveLength(2);
    expect(sentMessages(requests[1]!.body).at(-1)).toContain("512 KiB");
    expect(responses(entries)).toEqual(calls.map(({ id }) => ({ id, is_error: true })));
    expect(callParts(entries).at(-1)).toMatchObject({
      id: "call_c",
      arguments: { question: "Which one?" },
    });
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("does not take a short one beside it along when it is too large", async () => {
    const { requests, entries, result } = await run([
      { calls: [ask("call_a", { question: "x".repeat(2 * HALF) }), ask("call_b")] },
    ]);
    expect(requests).toHaveLength(1);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: true }]);
    expect(callParts(entries)[1]?.arguments).toEqual({ question: "Which one?" });
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });

  it("is one the output limit cut", async () => {
    const { entries, result } = await run([
      { calls: [ask("call_a")], cut: true },
      { text: "Never mind." },
    ]);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: true }]);
    expect(result?.status).toBe("success");
    expect(result).not.toHaveProperty("handedOver");
  });

  it("does not keep a valid one beside it from being handed over", async () => {
    const { requests, entries, result } = await run([
      { calls: [ask("call_a", {}), open("call_b")] },
    ]);
    expect(requests).toHaveLength(1);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: true }]);
    expect(result).toMatchObject({ status: "success", handedOver: true });
  });
});

const outputSchema = { type: "object", required: ["n"], properties: { n: { type: "number" } } };
const output = (id: string, data: unknown): WireCall => ({
  id,
  name: "output",
  arguments: { data },
});
/** One more than the loop forgives. */
const refusedOutputs = ["1", "2", "3", "4", "5"].map((id) => output(id, {}));

describe("an agent with an output schema", () => {
  it("is not asked for its output once a call is handed over", async () => {
    const { requests, sink, result } = await run([{ calls: [ask("call_a")] }], { outputSchema });
    expect(requests).toHaveLength(1);
    expect(stepsOf(sink.events, "reprompt")).toEqual([]);
    expect(result).toMatchObject({ status: "success", handedOver: true, output: null });
  });

  it("delivers the output it gives beside the call", async () => {
    const { requests, entries, result } = await run(
      [{ calls: [output("call_a", { n: 1 }), ask("call_b")] }],
      { outputSchema },
    );
    expect(requests).toHaveLength(1);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: false }]);
    expect(result).toMatchObject({ status: "success", handedOver: true, output: { n: 1 } });
  });

  it("fails on an `output` refused too often, whatever call is beside it", async () => {
    const { result } = await run([{ calls: [...refusedOutputs, ask("call_a")] }], { outputSchema });
    expect(result).toMatchObject({ status: "failed", error: { code: "terminal_tool_rejected" } });
    expect(result).not.toHaveProperty("handedOver");
  });

  it("hands nothing over when `output` alone ends the run", async () => {
    const { result } = await run([{ calls: [output("call_a", { n: 1 })] }], { outputSchema });
    expect(result?.status).toBe("success");
    expect(result).not.toHaveProperty("handedOver");
  });
});

describe("the tools a model is offered", () => {
  it.each([
    ["in a host process", { noWorkspace: true as const }, "publish_file"],
    ["in a workspace", { noWorkspace: undefined }, "grep"],
  ])(
    "are the agent's as without the application, then the application's: %s",
    async (_case, where, last) => {
      const runner = {
        ...where,
        extensionFactories: [searchTool()],
        outputSchema: { type: "object" },
        fileUploader: {
          content: async () => {
            throw new Error("unused");
          },
        },
      };
      const own = await offeredTools(runner);
      expect(own.slice(-3)).toContain(last);
      expect(await offeredTools({ ...runner, clientTools: [OPEN, ASK] })).toEqual([
        ...own,
        "open_page",
        "ask_question",
      ]);
    },
  );

  it("carry the declaration as given, and leave the instructions as they were", async () => {
    const opening = async (clientTools: ClientTool[]) => {
      const { requests } = await run([], { clientTools });
      const { tools, instructions } = sentOpening(requests[0]!.body);
      return { tools: JSON.parse(tools) as Array<{ function: unknown }>, instructions };
    };
    const [without, given] = [await opening([]), await opening([ASK])];
    expect(given.instructions).toBe(without.instructions);
    expect(given.tools.slice(0, -1)).toEqual(without.tools);
    expect(given.tools.at(-1)?.function).toMatchObject({ ...ASK });
  });
});

describe("the run that follows a call handed over", () => {
  const host = { byRunningModel: () => true };
  const stored = (turn: string, bodies: readonly TranscriptEntryBody[]): TranscriptEntry[] =>
    bodies.map((body, at) => ({ ...body, id: `${turn}_${at}`, turn_id: turn }));
  const given = (id: string, response: string): TranscriptEntryBody => ({
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id, response, is_error: false }],
  });
  const batch: WireAnswer = { calls: [ask("call_a"), search("call_b"), open("call_c")] };

  /** The conversation the next run's first request holds, each result by its call. */
  const continued = async (before: readonly TranscriptEntry[]) => {
    const { requests } = await run([{ text: "Done." }], {
      task: "Go on.",
      history: { entries: before, host },
    });
    return sentMessages(requests[0]!.body).map((message) => {
      const { role, content, tool_call_id: id } = JSON.parse(message) as Record<string, unknown>;
      return role === "tool" ? [id, content] : role;
    });
  };

  it("reads the application's results among those of the calls beside them", async () => {
    const { entries } = await run([batch]);
    expect(
      await continued([
        ...stored("run_1", entries),
        ...stored("run_2", [given("call_c", "Opened."), given("call_a", "The first.")]),
      ]),
    ).toEqual([
      "user",
      "assistant",
      ["call_a", "The first."],
      ["call_b", "Found."],
      ["call_c", "Opened."],
      "user",
    ]);
  });

  it("reads a call the application never answered as one with no result", async () => {
    const { entries } = await run([batch]);
    expect(await continued(stored("run_1", entries))).toEqual([
      "user",
      "assistant",
      ["call_b", "Found."],
      ["call_a", "No result provided"],
      ["call_c", "No result provided"],
      "user",
    ]);
  });
});

describe("a question to the person", () => {
  it("is handed over as a call of its own kind, which no client tool's reader takes for one", async () => {
    const { requests, entries, result } = await run([{ calls: [question("call_a")] }], {
      clientTools: undefined,
      question: QUESTION,
      toolCallStamp: () => ({ lookup: true }),
    });
    expect(requests).toHaveLength(1);
    expect(callParts(entries)).toEqual([
      {
        type: "tool_call",
        id: "call_a",
        name: "ask_user",
        arguments: { question: "Which one?" },
        lookup: true,
        question: true,
      },
    ]);
    expect(responses(entries)).toEqual([]);
    expect(result?.status).toBe("input_required");
    expect(result).not.toHaveProperty("handedOver");
  });

  it("waits for the calls made beside it, and is the only one of its message", async () => {
    const { requests, entries, result } = await run(
      [{ calls: [question("call_a"), search("call_s"), question("call_b", "And when?")] }],
      { question: QUESTION },
    );
    expect(requests).toHaveLength(1);
    expect(responses(entries).toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "call_b", is_error: true },
      { id: "call_s", is_error: false },
    ]);
    expect(JSON.stringify(entries)).toContain("Put all your questions in one call.");
    expect(result?.status).toBe("input_required");
  });

  it.each([
    ["the application's call first", [ask("call_a"), question("call_q")]],
    ["the question first", [question("call_q"), ask("call_a")]],
  ])("is what the run ends on, with a call to the application beside it: %s", async (_, calls) => {
    const { entries, result } = await run([{ calls }], { question: QUESTION });
    expect(responses(entries)).toEqual([]);
    expect(result?.status).toBe("input_required");
  });

  it("keeps the `output` given beside it, and asks for none", async () => {
    const alone = await run([{ calls: [question("call_q")] }], {
      question: QUESTION,
      outputSchema,
    });
    expect(alone.requests).toHaveLength(1);
    expect(alone.result).toMatchObject({ status: "input_required", output: null });
    const beside = await run([{ calls: [output("call_o", { n: 1 }), question("call_q")] }], {
      question: QUESTION,
      outputSchema,
    });
    expect(beside.result).toMatchObject({ status: "input_required", output: { n: 1 } });
  });

  it("tells how the loop ended, but leaves a failure and a cancel their own end", async () => {
    const endings: LoopEnding[] = [];
    const runner = {
      question: QUESTION,
      turnEnd: (ending: LoopEnding) => {
        endings.push(ending);
        return {};
      },
    };
    await run([{ calls: [question("call_q")] }], runner);
    const failed = await run([{ calls: [...refusedOutputs, question("call_q")] }], {
      ...runner,
      outputSchema,
    });
    expect(failed.result?.status).toBe("failed");
    const stop = new AbortController();
    await run(
      [{ calls: [search("call_s"), question("call_q")] }],
      { ...runner, extensionFactories: [searchTool(() => stop.abort())] },
      {},
      stop.signal,
    ).catch(() => {});
    expect(endings.map(({ finishReason, asked }) => [finishReason, asked])).toEqual([
      ["stop", { entry_id: expect.any(String), tool_call_id: "call_q" }],
      ["error", undefined],
      ["cancelled", undefined],
    ]);
  });

  it("is named by the entry that holds it, waited for, even under an id used before", async () => {
    const answers = [
      { calls: [question("call_0", "x".repeat(21))] },
      { calls: [question("call_0")] },
    ];
    const sink = createCaptureSink(async (entryId) => {
      await Bun.sleep(30);
      return { entryId };
    });
    const { entries, result } = await run(answers, { question: QUESTION }, {}, undefined, sink);
    const { entry_id, tool_call_id } = result!.asked as QuestionAskedStepData;
    expect(tool_call_id).toBe("call_0");
    expect(callParts([entries[Number(entry_id) - 1]!])).toMatchObject([
      { id: "call_0", arguments: { question: "Which one?" } },
    ]);
  });

  it("is told lost when its entry was not stored", async () => {
    const sink = createCaptureSink(async () => {
      throw new Error("not stored");
    });
    const { result } = await run(
      [{ calls: [question("call_q")] }],
      { question: QUESTION },
      {},
      undefined,
      sink,
    );
    expect(result).toMatchObject({ status: "input_required", asked: "lost" });
  });

  it("goes back to the model when its arguments break the bounds", async () => {
    const { requests, entries, result } = await run(
      [{ calls: [question("call_a", "x".repeat(21))] }, { calls: [question("call_b")] }],
      { question: QUESTION },
    );
    expect(requests).toHaveLength(2);
    expect(responses(entries)).toEqual([{ id: "call_a", is_error: true }]);
    expect(result?.status).toBe("input_required");
  });

  it("is offered after every other tool", async () => {
    expect(
      (
        await offeredTools({
          noWorkspace: true,
          extensionFactories: [searchTool()],
          clientTools: [OPEN],
          question: QUESTION,
        })
      ).slice(-2),
    ).toEqual(["open_page", "ask_user"]);
  });
});
