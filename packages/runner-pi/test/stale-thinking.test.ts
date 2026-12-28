// SPDX-License-Identifier: Apache-2.0

/** Reasoning a provider refuses to read again, in a real run against a stub that refuses it. */

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { PiRunnerOptions } from "../src/pi-runner.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { wireResponse, type WireAnswer } from "./wire-answers.ts";
import { entriesOf, runAgainstStub, stubGatewayModel, type StubRequest } from "./helpers.ts";

interface Block {
  type: string;
  signature?: string;
}
interface Body {
  system: unknown;
  tools: unknown;
  messages: Array<{ role: string; content: string | Block[] }>;
}

const bodyOf = ({ body }: StubRequest) => JSON.parse(body) as Body;
const thinkingOf = ({ content }: Body["messages"][number]): Block[] =>
  typeof content === "string" ? [] : content.filter(({ type }) => type === "thinking");
const signaturesOf = (request: StubRequest) =>
  bodyOf(request).messages.flatMap((message) => thinkingOf(message).map((part) => part.signature));

/** The first `count` messages of a request and what precedes them, as a signature binds them. */
const prefixOf = ({ system, tools, messages }: Body, count: number): string =>
  JSON.stringify([system, tools, messages.slice(0, count)], (key, value: unknown) => {
    if (key === "cache_control") return undefined;
    return Array.isArray(value) ? value.filter((part) => part?.type !== "thinking") : value;
  });

const badRequest = (message: string) =>
  Response.json(
    { type: "error", error: { type: "invalid_request_error", message } },
    { status: 400 },
  );

/** Claude 5.5 behind an endpoint Pi has no record of: a block out of its place is a 400. */
function claude(...answers: WireAnswer[]) {
  const boundTo = new Map<string, string>();
  let answered = 0;
  return (request: StubRequest): Response => {
    const body = bodyOf(request);
    const moved = body.messages.findIndex((message, at) =>
      thinkingOf(message).some(({ signature }) => boundTo.get(signature!) !== prefixOf(body, at)),
    );
    if (moved >= 0) {
      return badRequest(
        `messages.${moved}.content.0: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation.`,
      );
    }
    const id = String(++answered);
    boundTo.set(`sig_${id}`, prefixOf(body, body.messages.length));
    return wireResponse("anthropic-messages", { id, ...answers.shift() });
  };
}

const echo: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "echo",
    label: "echo",
    description: "Echoes.",
    parameters: unsafeSchema<{ size: number }>({
      type: "object",
      properties: { size: { type: "number" } },
    }),
    execute: async (_id, { size }) => ({
      content: [{ type: "text", text: "e".repeat(size) }],
      details: undefined,
    }),
  });
};
const call = (id: string, size = 1) => [{ id, name: "echo", arguments: { size } }];

const run = (
  respond: (request: StubRequest) => Response,
  runner: Partial<Omit<PiRunnerOptions, "model">> = {},
) =>
  runAgainstStub({
    // Summarized at some 59,900 tokens, 20,000 of them kept.
    model: (origin) => ({
      ...stubGatewayModel("anthropic-messages")(origin),
      contextWindow: 64_000,
      maxTokens: 4_096,
    }),
    respond,
    runner: { noWorkspace: true, extensionFactories: [echo], modelRetry: false, ...runner },
  });

const historyOf = (events: readonly RunEvent[]): PiRunnerOptions["history"] => ({
  entries: entriesOf(events).map((entry, at): TranscriptEntry => ({
    ...entry,
    id: String(at + 1),
    turn_id: "run_1",
  })),
  host: { byRunningModel: () => true },
});

describe("reasoning bound to a request that has changed since", () => {
  it("is left out of one replay, and the reasoning that follows is sent back", async () => {
    const respond = claude(
      { reasoning: "One.", calls: call("call_a") },
      { reasoning: "Two.", text: "First answer." },
      { reasoning: "Three.", calls: call("call_b") },
      { reasoning: "Four.", text: "Second answer." },
    );
    const first = await run(respond, { systemPrompt: "It is 15:00." });
    expect(first.requests.map(signaturesOf)).toEqual([[], ["sig_1"]]);

    const next = await run(respond, {
      systemPrompt: "It is 16:00.",
      history: historyOf(first.sink.events),
    });
    expect(next.requests.map(signaturesOf)).toEqual([["sig_1", "sig_2"], [], ["sig_3"]]);
    expect(next.requests[1]!.body).toContain("First answer.");
    expect(next.sink.finalized?.status).toBe("success");
    expect(JSON.stringify(entriesOf(next.sink.events))).not.toContain("different conversation");
  });

  it("is sent back as it was while nothing before it changes", async () => {
    const respond = claude({ reasoning: "One.", text: "First answer." }, { text: "Second." });
    const first = await run(respond);
    const next = await run(respond, { history: historyOf(first.sink.events) });
    expect(next.requests.map(signaturesOf)).toEqual([["sig_1"]]);
  });

  it("does not stop a run whose history was summarized", async () => {
    const { requests, sink } = await run(
      claude(
        { reasoning: "One.", calls: call("call_a", 90_000), promptTokens: 1_000 },
        { reasoning: "Two.", calls: call("call_b", 10), promptTokens: 61_000 },
        { text: "Goal: rain." },
        { text: "Done.", promptTokens: 23_000 },
      ),
    );
    expect(requests.map(signaturesOf)).toEqual([[], ["sig_1"], [], ["sig_2"], []]);
    expect(sink.finalized?.status).toBe("success");
  });

  it("is not what another refusal is about", async () => {
    const first = await run(claude({ reasoning: "One.", text: "First answer." }));
    const next = await run(() => badRequest("tools.0: Invalid name"), {
      history: historyOf(first.sink.events),
    });
    expect(next.requests).toHaveLength(1);
    expect(next.sink.finalized?.status).toBe("failed");
  });
});
