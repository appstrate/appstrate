// SPDX-License-Identifier: Apache-2.0

/**
 * The tools an application declares on the Responses API, driven by the official client: the calls
 * its agent hands over, their outputs, and what every read of the response says of them.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import OpenAI from "openai";
import type {
  FunctionTool,
  Response as ApiResponse,
  ResponseCreateParamsNonStreaming,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { eq } from "drizzle-orm";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT } from "@appstrate/core/transcript";
import { runs } from "@appstrate/db/schema";
import { db } from "../../helpers/db.ts";
import { NOTE_TOOL, responsesSuite, seedServedAgent } from "../../helpers/responses-api.ts";
import { hang, runEnded, scriptModel } from "../../helpers/scripted-model.ts";
import {
  sentMessages,
  wireResponse,
  type WireAnswer,
} from "../../../../../packages/runner-pi/test/wire-answers.ts";

const ASK: FunctionTool = {
  type: "function",
  name: "ask_question",
  description: "Asks the user.",
  parameters: {
    type: "object",
    properties: { question: { type: "string" } },
    required: ["question"],
  },
  strict: false,
};
/** Declared with what the format requires alone. */
const OPEN = { type: "function", name: "open_page" } as FunctionTool;
const ECHO = [
  ASK,
  {
    type: "function",
    name: "open_page",
    description: null,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: null,
  },
];

const ask = (id: string, question: unknown = "Which city?") => ({
  id,
  name: ASK.name,
  arguments: { question },
});
const output = (call_id: string, given: string): ResponseInputItem => ({
  type: "function_call_output",
  call_id,
  output: given,
});

describe("the application's tools on the Responses API", () => {
  const api = responsesSuite();
  let bodies: string[];
  beforeEach(() => {
    bodies = [];
  });

  /** Plays `answers` to the model's requests in order, then "Done.". */
  function serve(...answers: WireAnswer[]) {
    scriptModel(async (body) => {
      const step = bodies.push(body);
      return wireResponse("openai-completions", {
        id: String(step),
        ...(answers[step - 1] ?? { text: "Done." }),
      });
    });
  }

  const create = (params: Partial<ResponseCreateParamsNonStreaming> = {}) =>
    api.client.responses.create({ model: api.agent, input: "Paint it.", ...params });
  const handOver = () => create({ tools: [ASK, OPEN] });

  const handed = ({ output }: ApiResponse) =>
    output.filter((item): item is ResponseFunctionToolCall => item.type === "function_call");
  const types = ({ output }: ApiResponse) => output.map(({ type }) => type);
  const offered = (body: string) =>
    (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools?.map(
      (tool) => tool.function.name,
    ) ?? [];
  const lastMessages = (body: string, count: number) =>
    sentMessages(body)
      .slice(-count)
      .map((message) => JSON.parse(message) as Record<string, unknown>);

  async function refusal(request: Promise<unknown>) {
    const before = await db.$count(runs);
    const err = await request.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    if (!(err instanceof OpenAI.APIError)) throw new Error(`Not refused: ${String(err)}`);
    expect(await db.$count(runs)).toBe(before);
    const { status, code, param, message } = err;
    return { status, code, param, message };
  }

  it("streams the call its agent hands over, then goes on from its output", async () => {
    serve({ text: "Let me ask.", calls: [ask("call_a")] }, { text: "Lyon it is." });
    const events: ResponseStreamEvent[] = [];
    const stream = api.client.responses.stream({
      model: api.agent,
      input: "Paint it.",
      tools: [ASK, OPEN],
    });
    for await (const event of stream) events.push(event);
    const first = await stream.finalResponse();

    expect(offered(bodies[0]!)).toEqual(expect.arrayContaining([ASK.name, OPEN.name]));
    expect(first.status).toBe("completed");
    expect(types(first)).toEqual(["message", "function_call"]);
    const [call] = handed(first);
    expect(call).toMatchObject({
      id: `fc_${first.id}_0`,
      call_id: "call_a",
      name: ASK.name,
      arguments: '{"question":"Which city?"}',
      status: "completed",
    });
    expect(events.slice(-5).map(({ type }) => type)).toEqual([
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    // Every event that carries the response echoes the tools, and a later read gives the same.
    const carried = events.flatMap((event) => ("response" in event ? [event.response] : []));
    expect(carried).toHaveLength(3);
    for (const { tools } of carried) expect<unknown>(tools).toEqual(ECHO);
    const read = await api.client.responses.retrieve(first.id);
    expect<unknown>(read.tools).toEqual(ECHO);
    const last = events.at(-1)!;
    if (last.type !== "response.completed") throw new Error(last.type);
    expect(read.output).toEqual(last.response.output);

    const second = await create({
      previous_response_id: first.id,
      input: [output(call!.call_id, "Lyon")],
      tools: [ASK],
    });
    expect(second.output_text).toBe("Lyon it is.");
    expect(second.previous_response_id).toBe(first.id);
    expect<unknown>(second.tools).toEqual([ASK]);
    expect((await runEnded(second.id)).input).toBeNull();
    expect(lastMessages(bodies[1]!, 3)).toMatchObject([
      { role: "assistant", tool_calls: [{ id: "call_a" }] },
      { role: "tool", tool_call_id: "call_a", content: "Lyon" },
      { role: "user" },
    ]);
  });

  it("does the same exchange in the background", async () => {
    serve({ calls: [ask("call_a")] }, { text: "Lyon it is." });
    const queued = await create({ tools: [ASK, OPEN], background: true });
    expect(queued.output).toEqual([]);
    expect<unknown>(queued.tools).toEqual(ECHO);
    await runEnded(queued.id);
    const first = await api.client.responses.retrieve(queued.id);
    expect<unknown>(first.tools).toEqual(ECHO);
    expect(types(first)).toEqual(["function_call"]);

    const next = await create({
      previous_response_id: first.id,
      input: [output(handed(first)[0]!.call_id, "Lyon")],
      background: true,
    });
    await runEnded(next.id);
    const second = await api.client.responses.retrieve(next.id);
    expect(second.output_text).toBe("Lyon it is.");
    expect(second.tools).toEqual([]);
  });

  it("takes the outputs of two calls together, and a message after them", async () => {
    serve({ calls: [ask("call_a"), { id: "call_b", name: OPEN.name, arguments: {} }] });
    const first = await handOver();
    expect(handed(first).map(({ call_id, name }) => [call_id, name])).toEqual([
      ["call_a", ASK.name],
      ["call_b", OPEN.name],
    ]);
    const second = await create({
      previous_response_id: first.id,
      input: [
        output("call_b", "opened"),
        {
          type: "function_call_output",
          call_id: "call_a",
          output: [{ type: "input_text", text: "Lyon" }],
        },
        { role: "user", content: "In June." },
      ],
    });
    expect((await runEnded(second.id)).input).toEqual({ message: "In June." });
    expect(lastMessages(bodies[1]!, 3)).toMatchObject([
      { role: "tool", tool_call_id: "call_a", content: "Lyon" },
      { role: "tool", tool_call_id: "call_b", content: "opened" },
      { role: "user" },
    ]);
    expect(JSON.stringify(lastMessages(bodies[1]!, 1))).toContain("In June.");
  });

  it("refuses an output missing, unknown, or sent without `previous_response_id`", async () => {
    serve({ calls: [ask("call_a"), ask("call_b")] });
    const first = await handOver();
    const previous_response_id = first.id;
    const missing = {
      status: 400,
      param: "input",
      message: expect.stringContaining("No tool output found for function call call_b."),
    };
    const input = [output("call_a", "Lyon")];
    expect(await refusal(create({ previous_response_id, input }))).toMatchObject(missing);
    expect(
      await refusal(
        create({ previous_response_id, input: [...input, { role: "user", content: "Well?" }] }),
      ),
    ).toMatchObject(missing);
    expect(await refusal(create({ previous_response_id, input: "Well?" }))).toMatchObject({
      message: expect.stringContaining("No tool output found for function call call_a."),
    });
    const both = [...input, output("call_b", "x")];
    expect(
      await refusal(create({ previous_response_id, input: [...both, output("call_c", "x")] })),
    ).toMatchObject({
      status: 400,
      param: "input",
      message: expect.stringContaining("No tool call found"),
    });
    // The whole conversation again, as an SDK that is not told to continue the response sends it.
    expect(
      await refusal(
        create({
          input: [
            { role: "user", content: "Paint it." },
            ...(first.output as ResponseInputItem[]),
            ...both,
          ],
        }),
      ),
    ).toMatchObject({
      status: 400,
      param: "input[3]",
      message: expect.stringContaining("`previous_response_id`"),
    });
  });

  it("gives the whole arguments of a call, longer than a reader is served of the transcript", async () => {
    const question = "é".repeat(10_000);
    serve({ calls: [ask("call_a", question)] });
    const first = await handOver();
    expect(JSON.parse(handed(first)[0]!.arguments)).toEqual({ question });
    expect((await api.client.responses.retrieve(first.id)).output).toEqual(first.output);
  });

  it("gives arguments that look like an image as the model wrote them", async () => {
    const args = { question: "This one?", image: { type: "image", data: "aGVsbG8=" } };
    serve({ calls: [{ ...ask("call_a"), arguments: args }] });
    const first = await handOver();
    expect(JSON.parse(handed(first)[0]!.arguments)).toEqual(args);
  });

  it("shows no call too large to be stored whole, but the shorter one made after it", async () => {
    serve(
      { calls: [ask("call_a", "x".repeat(TRANSCRIPT_ENTRY_BYTE_LIMIT))] },
      { calls: [ask("call_b")] },
    );
    const response = await handOver();
    expect(bodies).toHaveLength(2);
    expect(handed(response).map(({ call_id }) => call_id)).toEqual(["call_b"]);
  });

  it("takes two tools of one `$id`, of another draft, in one request and the next", async () => {
    serve();
    const parameters = {
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "https://example.com/arguments",
      ...ASK.parameters,
    };
    const tools = [
      { ...ASK, parameters },
      { ...OPEN, parameters: { ...parameters, required: [] } },
    ];
    for (const request of [tools, tools.toReversed()]) {
      expect(await create({ tools: request })).toMatchObject({
        status: "completed",
        tools: request.map(({ name, parameters }) => ({ name, parameters })),
      });
    }
  });

  it("shows no call that was refused for its arguments", async () => {
    serve({ calls: [ask("call_a", { not: "a text" })] }, { text: "Never mind." });
    const response = await handOver();
    expect(bodies).toHaveLength(2);
    expect(types(response)).toEqual(["message"]);
    expect(response.output_text).toBe("Never mind.");
  });

  it("shows the calls of a run that asked the person a question beside them, and takes their outputs", async () => {
    serve({ calls: [ask("call_a")] }, { text: "Lyon it is." });
    const { id } = await handOver();
    await db.update(runs).set({ status: "input_required" }).where(eq(runs.id, id));
    const read = await api.client.responses.retrieve(id);
    expect(read).toMatchObject({ status: "completed", completed_at: expect.any(Number) });
    expect(types(read)).toEqual(["function_call"]);
    const next = await create({ previous_response_id: id, input: [output("call_a", "Lyon")] });
    expect(next.output_text).toBe("Lyon it is.");
  });

  it("shows no call of a run that failed or was stopped", async () => {
    serve({ text: "Let me ask.", calls: [ask("call_a")] });
    const { id } = await handOver();
    for (const status of ["failed", "timeout", "cancelled"] as const) {
      await db.update(runs).set({ status, error: "x" }).where(eq(runs.id, id));
      const read = await api.client.responses.retrieve(id);
      expect(types(read)).toEqual(["message"]);
      expect<unknown>(read.tools).toEqual(ECHO);
    }
  });

  it("echoes the tools of a response that is cancelled, which calls none", async () => {
    scriptModel((_, signal) => hang(signal));
    const { id } = await create({ tools: [ASK, OPEN], background: true });
    const cancelled = await api.client.responses.cancel(id);
    expect(cancelled).toMatchObject({ status: "cancelled", output: [] });
    expect<unknown>(cancelled.tools).toEqual(ECHO);
  });

  it("refuses the name of every tool a run is given, and hands over any other", async () => {
    const agent = await seedServedAgent(api.ctx, "equipped", {
      ...NOTE_TOOL,
      output: { schema: { type: "object", properties: { n: { type: "number" } } } },
    });
    serve({ calls: [{ id: "call_a", name: "bash", arguments: {} }] });
    const response = await create({ model: agent, tools: [{ ...OPEN, name: "bash" }] });
    expect(handed(response)).toMatchObject([{ name: "bash" }]);

    const own = offered(bodies[0]!).filter((name) => name !== "bash");
    expect(own).toContain("output");
    expect(own.some((name) => name.endsWith("__note"))).toBe(true);
    for (const name of own) {
      expect(await refusal(create({ model: agent, tools: [{ ...OPEN, name }] }))).toMatchObject({
        status: 400,
        param: "tools[0].name",
      });
    }
  });

  it("refuses in OpenAI's error body, with the place of what it refuses", async () => {
    const parameters = { type: "object", properties: { q: { type: "text" } } };
    expect(await refusal(create({ tools: [ASK, { ...OPEN, parameters }] }))).toMatchObject({
      status: 400,
      code: "invalid_request",
      param: "tools[1].parameters",
    });
    expect(await refusal(create({ tools: [{ ...ASK, name: "a b" }] }))).toMatchObject({
      status: 400,
      code: "validation_failed",
      param: "tools[0].name",
    });
  });

  it("tells a coding harness, in one refusal, all that an agent does not take from it", async () => {
    const request = create({
      instructions: "You are a coding agent.",
      tools: [ASK, { type: "custom", name: "apply_patch" }, { type: "web_search" }],
      tool_choice: "auto",
      parallel_tool_calls: false,
      reasoning: { effort: "high" },
      store: false,
      include: ["reasoning.encrypted_content"],
    });
    const { code, message } = await refusal(request);
    expect(code).toBe("unsupported_parameter");
    for (const name of ["instructions", "tools", "parallel_tool_calls", "reasoning", "store"]) {
      expect(message).toContain(`\`${name}\``);
    }
    expect(message).toContain("only tools of type `function`");
  });

  it("changes nothing of a request without them", async () => {
    serve();
    const responses = [await create(), await create({ tools: [] })];
    for (const { id, tools } of responses) {
      expect(tools).toEqual([]);
      expect((await runEnded(id)).clientTools).toBeNull();
    }
    expect(offered(bodies[0]!)).toEqual(offered(bodies[1]!));
  });
});
