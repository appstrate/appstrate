// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import type { ResponseCreateParamsBase } from "openai/resources/responses/responses";
import { createAjv } from "@appstrate/core/ajv";
import { ApiError } from "../../../../src/lib/errors.ts";
import {
  createResponseBodySchema,
  parseCreateRequest,
  parseModel,
  readInput,
  toAgentInput,
} from "../../../../src/services/responses/request.ts";

/** What the platform honours, and what it accepts because an agent does it anyway. */
const ACCEPTED: Partial<Record<keyof ResponseCreateParamsBase, unknown>> = {
  model: "@scope/name",
  input: "Hi",
  previous_response_id: "run_1",
  stream: true,
  background: true,
  tools: [{ type: "function", name: "look", parameters: null, strict: true }],
  parallel_tool_calls: true,
  service_tier: "auto",
  store: true,
  stream_options: { include_obfuscation: false },
  text: { format: { type: "text" } },
  tool_choice: "auto",
  top_logprobs: 0,
  truncation: "auto",
};

/** One value of each parameter that asks for something else; the client's own list of them. */
const REFUSED = {
  access_programs: ["a"],
  background_options: { a: 1 },
  context_management: [{ type: "compaction" }],
  conversation: "conv_1",
  image: { a: 1 },
  include: ["reasoning.encrypted_content"],
  instructions: "Be brief",
  max_output_tokens: 100,
  max_tool_calls: 1,
  metadata: { a: "b" },
  moderation: { a: 1 },
  parallel_tool_calls: false,
  prompt: { id: "pmpt_1" },
  prompt_cache_key: "key",
  prompt_cache_options: { a: 1 },
  prompt_cache_retention: "24h",
  reasoning: { effort: "high" },
  safety_identifier: "user-1",
  service_tier: "priority",
  store: false,
  stream_options: { include_obfuscation: true },
  temperature: 0,
  text: { format: { type: "json_object" } },
  tool_choice: "none",
  tools: [{ type: "web_search" }],
  top_logprobs: 1,
  top_p: 0.5,
  truncation: "disabled",
  user: "user-1",
} satisfies Record<
  Exclude<
    keyof ResponseCreateParamsBase,
    "model" | "input" | "previous_response_id" | "stream" | "background"
  >,
  unknown
>;

function refusal(run: () => unknown): ApiError {
  try {
    run();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error("Not refused");
}

describe("the parameters of a create request", () => {
  it("are those of the official client", () => {
    expect(Object.keys(createResponseBodySchema.shape).sort()).toEqual(
      [...new Set([...Object.keys(ACCEPTED), ...Object.keys(REFUSED)])].sort(),
    );
  });

  it("are accepted when the platform honours them or behaves so anyway", () => {
    expect<unknown>(parseCreateRequest(ACCEPTED)).toEqual(ACCEPTED);
  });

  it.each(Object.entries(REFUSED))("%s is refused by name", (name, value) => {
    const { status, code, param, message } = refusal(() =>
      parseCreateRequest({ ...ACCEPTED, [name]: value }),
    );
    expect({ status, code, param }).toEqual({
      status: 400,
      code: "unsupported_parameter",
      param: name,
    });
    expect(message).toContain(`\`${name}\``);
  });

  it.each(Object.keys(REFUSED))("%s is accepted when it asks for nothing", (name) => {
    for (const nothing of [null, "", [], {}, { a: null, b: { c: [] } }]) {
      expect(() => parseCreateRequest({ ...ACCEPTED, [name]: nothing })).not.toThrow();
    }
  });

  it("name the tools of another type among what they refuse", () => {
    const tools = [
      { type: "function", name: "shell", parameters: { type: "object" }, strict: false },
      { type: "custom", name: "apply_patch" },
      { type: "web_search" },
    ];
    const { code, param, message } = refusal(() =>
      parseCreateRequest({
        model: "@a/b",
        input: "Hi",
        instructions: "Code.",
        store: false,
        tools,
      }),
    );
    expect({ code, param }).toEqual({ code: "unsupported_parameter", param: "instructions" });
    expect(message).toMatch(/`store`.*`tools` \(only tools of type `function`/);
  });

  it("are refused when the format does not have them, whatever their value", () => {
    expect(refusal(() => parseCreateRequest({ ...ACCEPTED, made_up: null }))).toMatchObject({
      code: "unsupported_parameter",
      param: "made_up",
    });
    const given = JSON.parse('{"constructor":1,"__proto__":2}') as Record<string, unknown>;
    expect(refusal(() => parseCreateRequest(given)).message).toMatch(/`constructor`.*`__proto__`/);
  });
});

describe("the model", () => {
  it("names an agent and its version", () => {
    expect(parseModel("@acme/support")).toEqual({ agentId: "@acme/support", version: undefined });
    expect(parseModel("@acme/support@1.2.0")).toEqual({
      agentId: "@acme/support",
      version: "1.2.0",
    });
    expect(parseModel("@acme/support@^1.0.0")).toMatchObject({ version: "^1.0.0" });
    expect(parseModel("@acme/support@draft")).toMatchObject({ version: "draft" });
  });
});

describe("the input", () => {
  it("is the message when it is a text", () => {
    for (const continues of [false, true]) {
      expect(readInput("Hi", continues)).toEqual({ results: [], message: "Hi", earlier: [] });
    }
  });

  it("splits after the assistant's last message, whatever stood between them", () => {
    const { results, message, earlier } = readInput(
      [
        { role: "user", content: "One" },
        { role: "user", content: [{ type: "input_text", text: "Two" }] },
        { type: "reasoning", id: "rs_1", summary: [] },
        { type: "mcp_call", id: "mcp_1" },
        { type: "function_call", call_id: "c1", name: "look", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "x" },
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [
            { type: "output_text", text: "Three", annotations: [] },
            { type: "refusal", refusal: ", no" },
          ],
        },
        { role: "user", content: "Four" },
        { type: "reasoning", id: "rs_2", summary: [] },
        { role: "user", content: "Five" },
      ],
      false,
    );
    expect(results).toEqual([]);
    expect(message).toBe("Four\n\nFive");
    expect(earlier).toEqual([
      { role: "user", text: "One" },
      { role: "user", text: "Two" },
      { role: "assistant", text: "Three, no" },
    ]);
  });

  const user = { role: "user", content: "In June?" };
  const output = (call_id: unknown, given: unknown = "x") => ({
    type: "function_call_output",
    call_id,
    output: given,
  });
  const CALL = { type: "function_call", call_id: "c1", name: "look", arguments: "{}" };

  it("gives the results a continued response waits for, with a message or without", () => {
    const parts = [
      { type: "input_text", text: "Ly" },
      { type: "input_text", text: "on" },
    ];
    const results = [
      { callId: "c1", output: "Lyon" },
      { callId: "c2", output: "" },
    ];
    const outputs = [CALL, output("c1", parts), output("c2", "")];
    const alone = readInput(outputs, true);
    expect(alone).toEqual({ results, earlier: [] });
    expect(readInput([...outputs, user], true)).toEqual({
      results,
      message: "In June?",
      earlier: [],
    });
  });

  it.each<[string, Record<string, unknown>[], string]>([
    ["without the call it answers", [output(undefined), user], "input[0].call_id"],
    ["with an image", [output("c1", [{ type: "input_image" }])], "input[0].output[0]"],
    ["with a file", [output("c1", [{ type: "input_file" }])], "input[0].output[0]"],
    ["without an output", [output("c1", null)], "input[0].output"],
    ["after the message", [user, output("c1")], "input[1]"],
  ])("refuses a result %s", (_, input, param) => {
    expect(refusal(() => readInput(input, true))).toMatchObject({
      status: 400,
      code: "invalid_request",
      param,
    });
  });

  it.each<[string, Record<string, unknown>[]]>([
    // What the loop of an agent SDK sends when it is not told to continue a response.
    ["its call", [user, CALL, output("c1")]],
    ["the assistant's last message", [{ role: "assistant", content: "Hi" }, output("c1"), user]],
    ["nothing", [output("c1")]],
  ])("sends a result that follows %s to `previous_response_id`", (_, input) => {
    const { status, param, message } = refusal(() => readInput(input, false));
    expect({ status, param }).toEqual({
      status: 400,
      param: `input[${input.findIndex(({ type }) => type === "function_call_output")}]`,
    });
    expect(message).toContain("with `previous_response_id`");
  });
});

describe("toAgentInput", () => {
  it("compiles an agent's schema once for all the requests it judges", () => {
    const compile = spyOn(Object.getPrototypeOf(createAjv()), "compile");
    try {
      const ask = () =>
        toAgentInput(
          {
            id: "@scope/counter",
            manifest: {
              input: { schema: { type: "object", properties: { once: { type: "string" } } } },
            },
          } as unknown as Parameters<typeof toAgentInput>[0],
          { results: [], message: "42", earlier: [] },
        );
      expect([ask(), ask()]).toEqual([{ once: "42" }, { once: "42" }]);
      expect(compile).toHaveBeenCalledTimes(1);
    } finally {
      compile.mockRestore();
    }
  });
});
