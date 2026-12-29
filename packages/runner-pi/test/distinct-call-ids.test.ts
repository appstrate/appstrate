// SPDX-License-Identifier: Apache-2.0

/** Calls a model makes in one message under one id, in a real run against a scripted model. */

import { describe, expect, it } from "bun:test";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { entriesOf, runAgainstStub, stubGatewayModel } from "./helpers.ts";
import { wireResponse, type WireCall } from "./wire-answers.ts";

type Format = "openai-completions" | "openai-responses" | "mistral-conversations";

interface Wire {
  messages?: Array<{
    tool_calls?: Array<{ id: string; function: { arguments: string } }>;
    tool_call_id?: string;
    content?: unknown;
  }>;
  input?: Array<{ type?: string; call_id: string; arguments?: string; output?: unknown }>;
}

/** Answers its `label`: "slow" only once "fast" has, so the two run together or never end. */
function labelTool(): ExtensionFactory {
  const fast = Promise.withResolvers<void>();
  return (pi) => {
    pi.registerTool({
      name: "label",
      label: "label",
      description: "Answers its label.",
      parameters: unsafeSchema<{ label: string }>({
        type: "object",
        properties: { label: { type: "string" } },
      }),
      async execute(_id, { label }) {
        if (label === "slow") await fast.promise;
        return { content: [{ type: "text", text: `${label} result` }], details: undefined };
      },
    });
    pi.on("tool_execution_end", ({ result }) => {
      if (JSON.stringify(result).includes("fast result")) fast.resolve();
    });
  };
}

const call = (id: string, label: string): WireCall => ({ id, name: "label", arguments: { label } });

/** The calls and the results of the run's second request, and of its transcript, as id and text. */
async function run(format: Format, calls: WireCall[]) {
  const answers = [{ calls }, { text: "Done." }];
  const { requests, sink } = await runAgainstStub({
    model: stubGatewayModel(format),
    respond: () => wireResponse(format, answers.shift()!),
    runner: { noWorkspace: true, modelRetry: false, extensionFactories: [labelTool()] },
  });
  expect(sink.finalized?.status).toBe("success");
  const { messages = [], input = [] } = JSON.parse(requests[1]!.body) as Wire;
  const parts = entriesOf(sink.events).flatMap((entry) =>
    entry.kind === "message" ? [...entry.parts] : [],
  );
  const text = (value: unknown) => /slow|fast/.exec(JSON.stringify(value))![0];
  return {
    sent: {
      calls: [
        ...messages.flatMap(({ tool_calls = [] }) =>
          tool_calls.map((each) => [each.id, text(each.function.arguments)]),
        ),
        ...input.flatMap((item) =>
          item.type === "function_call" ? [[item.call_id, text(item.arguments)]] : [],
        ),
      ],
      results: [
        ...messages.flatMap(({ tool_call_id, content }) =>
          tool_call_id ? [[tool_call_id, text(content)]] : [],
        ),
        ...input.flatMap((item) =>
          item.type === "function_call_output" ? [[item.call_id, text(item.output)]] : [],
        ),
      ],
    },
    stored: {
      calls: parts.flatMap((part) =>
        part.type === "tool_call" ? [[part.id, text(part.arguments)]] : [],
      ),
      results: parts.flatMap((part) =>
        part.type === "tool_call_response" ? [[part.id, text(part.response)]] : [],
      ),
    },
  };
}

describe("calls of one message", () => {
  const FRESH = expect.stringMatching(/^[a-z0-9]{9}$/);

  // Of two calls of one `openai-completions` message that share an id, Pi makes a single one.
  it.each([
    ["mistral-conversations", "call_1", "call_1"],
    ["openai-responses", "call_1", "call_1"],
    ["openai-completions", "", FRESH],
  ] as const)("have each its own result when they share an id (%s)", async (format, id, first) => {
    const { sent, stored } = await run(format, [call(id, "slow"), call(id, "fast")]);
    expect(sent.calls).toEqual([
      [first, "slow"],
      [FRESH, "fast"],
    ]);
    expect(new Set(sent.calls.map(([id]) => id)).size).toBe(2);
    expect(sent.results).toEqual(sent.calls);
    expect(new Set(stored.calls.map(([id]) => id)).size).toBe(2);
    expect(stored.calls.map(([, label]) => label)).toEqual(["slow", "fast"]);
    // In the order they ended.
    expect(stored.results).toEqual(stored.calls.toReversed());
  });

  it("keep the ids the model gave when they differ", async () => {
    const { sent, stored } = await run("openai-completions", [
      call("call_1", "slow"),
      call("call_2", "fast"),
    ]);
    const given = [
      ["call_1", "slow"],
      ["call_2", "fast"],
    ];
    expect(sent).toEqual({ calls: given, results: given });
    expect(stored.calls).toEqual(given);
  });
});
