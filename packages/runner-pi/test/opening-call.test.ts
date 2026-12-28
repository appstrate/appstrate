// SPDX-License-Identifier: Apache-2.0

/** A loop its host opens on a call: no model writes it, and none is asked unless the turn goes on. */

import { describe, expect, it } from "bun:test";
import type { LoopEnding, PiRunnerOptions } from "../src/pi-runner.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  createCaptureSink,
  entriesOf,
  runAgainstStub,
  stubGatewayModel,
  type StubRequest,
} from "./helpers.ts";
import { wireResponse, type WireFormat } from "./wire-answers.ts";

const OPENING = { id: "call_host", name: "launch", arguments: { run: "run_1", words: "Café ☕" } };

type CaptureSink = ReturnType<typeof createCaptureSink>;
type Made = Array<{ id: string; args: unknown }>;

/** The assistant messages recorded, whoever wrote them. */
const writtenOn = (sink: CaptureSink) =>
  entriesOf(sink.events).flatMap((entry) =>
    entry.kind === "message" && entry.role === "assistant" ? [entry] : [],
  );

/** The model of the stub answers in words, whatever it reads. */
async function openedOn(
  { ends }: { ends: boolean },
  {
    runner,
    contextWindow,
    stop,
    made = [],
    sink = createCaptureSink(),
    format = "openai-completions",
    model,
  }: {
    runner?: Partial<PiRunnerOptions>;
    contextWindow?: number;
    stop?: AbortController;
    made?: Made;
    sink?: CaptureSink;
    format?: WireFormat;
    model?: string;
  } = {},
) {
  let ending: LoopEnding | undefined;
  const launch: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "launch",
      label: "launch",
      description: "Launches.",
      parameters: unsafeSchema<object>({ type: "object", properties: {} }),
      execute: async (id: string, args: unknown) => {
        made.push({ id, args });
        return {
          content: [{ type: "text", text: "launched" }],
          details: undefined,
          ...(ends ? { terminate: true } : {}),
        };
      },
    });
    pi.on("before_agent_start", () => stop?.abort());
  };
  const { requests } = await runAgainstStub({
    sink,
    model: (origin) => ({
      ...stubGatewayModel(format)(origin),
      ...(contextWindow ? { contextWindow } : {}),
      ...(model ? { id: model } : {}),
    }),
    respond: () => wireResponse(format, { text: "Told." }),
    ...(stop ? { signal: stop.signal } : {}),
    runner: {
      noWorkspace: true,
      extensionFactories: [launch],
      modelRetry: false,
      openingCall: OPENING,
      turnEnd: (loop) => {
        ending = loop;
        return {};
      },
      ...runner,
    },
  });
  return { made, requests, messages: writtenOn(sink), sink, ending: ending! };
}

const messagesOf = ({ body }: StubRequest) =>
  (JSON.parse(body) as { messages: Array<Record<string, unknown>> }).messages;

describe("PiRunner openingCall", () => {
  it("makes the call as given and asks no model when its result ends the turn", async () => {
    const { made, requests, messages, sink, ending } = await openedOn({ ends: true });
    expect(made).toEqual([{ id: "call_host", args: OPENING.arguments }]);
    expect(requests).toEqual([]);
    expect(ending).toMatchObject({ finishReason: "stop", modelCalls: 0 });
    expect(sink.finalized?.status).toBe("success");
    // Nothing of a request that was never made: no model, no usage, no wait.
    expect(messages).toEqual([
      {
        kind: "message",
        role: "assistant",
        parts: [expect.objectContaining({ type: "tool_call", ...OPENING })],
        finish_reason: "tool_call",
      },
    ] as never);
  });

  it("asks the model once the turn goes on, which reads the call and its result", async () => {
    const { made, requests, messages, ending } = await openedOn({ ends: false });
    expect(made).toHaveLength(1);
    expect(requests).toHaveLength(1);
    const [call, result] = messagesOf(requests[0]!).slice(-2);
    expect(call).toMatchObject({
      role: "assistant",
      tool_calls: [
        {
          id: "call_host",
          function: { name: "launch", arguments: JSON.stringify(OPENING.arguments) },
        },
      ],
    });
    expect(result).toMatchObject({ role: "tool", tool_call_id: "call_host", content: "launched" });
    expect(messages.map((entry) => "model" in entry)).toEqual([false, true]);
    expect(ending).toMatchObject({ finishReason: "stop", modelCalls: 1 });
  });

  it("is taken by Gemini, which refuses a call of its turn that carries no signature", async () => {
    const { requests } = await openedOn(
      { ends: false },
      { format: "google-generative-ai", model: "gemini-4-neon" },
    );
    const { contents } = JSON.parse(requests[0]!.body) as { contents: { parts: object[] }[] };
    const [call, result] = contents.slice(-2);
    expect(call!.parts).toEqual([
      {
        functionCall: { id: "call_host", name: "launch", args: OPENING.arguments },
        thoughtSignature: "skip_thought_signature_validator",
      },
    ]);
    expect(result!.parts).toMatchObject([{ functionResponse: { id: "call_host" } }]);
  });

  it("leaves the model's calls their whole limit", async () => {
    const { requests } = await openedOn({ ends: false }, { runner: { maxModelCalls: 2 } });
    expect(messagesOf(requests[0]!).at(-1)).toMatchObject({ role: "tool" });
  });

  it("keeps the call of a loop stopped before it began, and does not run it", async () => {
    const made: Made = [];
    const sink = createCaptureSink();
    const stopped = openedOn({ ends: true }, { stop: new AbortController(), made, sink });
    await expect(stopped).rejects.toThrow("aborted");
    expect(made).toEqual([]);
    expect(writtenOn(sink)).toHaveLength(1);
  });

  it("leaves the summary written before its prompt to the model", async () => {
    const history = Array.from({ length: 12 }, (_, turn): TranscriptEntry[] => [
      {
        kind: "message",
        role: "user",
        id: `${turn * 2 + 1}`,
        turn_id: `run_${turn}`,
        parts: [{ type: "text", content: `Question ${turn}. ${"word ".repeat(4_000)}` }],
      },
      {
        kind: "message",
        role: "assistant",
        id: `${turn * 2 + 2}`,
        turn_id: `run_${turn}`,
        parts: [{ type: "text", content: `Answer ${turn}.` }],
        model: "gateway-model",
        finish_reason: "stop",
      },
    ]).flat();
    const { made, requests, messages, ending } = await openedOn(
      { ends: true },
      {
        runner: { history: { entries: history, host: { byRunningModel: () => true } } },
        contextWindow: 60_000,
      },
    );
    expect(requests.length).toBeGreaterThan(0);
    expect(made).toHaveLength(1);
    expect(messages).toHaveLength(1);
    // The context is what that summary left: the opening asked for none.
    expect(ending.context?.tokens).toBeGreaterThan(0);
  });
});
