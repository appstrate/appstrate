// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { entriesOf, offeredTools, runAgainstStub, stubGatewayModel } from "./helpers.ts";

describe("PiRunner — output tool", () => {
  it("offers no `output` without an output schema", async () => {
    expect(await offeredTools()).not.toContain("output");
  });

  it("advertises the declared schema as the `data` argument", async () => {
    const { requests } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: {
        modelRetry: false,
        outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
      },
    });
    const body = JSON.parse(requests[0]!.body) as {
      tools: Array<{ function: { name: string; parameters: { properties: { data: unknown } } } }>;
    };
    const output = body.tools.find((t) => t.function.name === "output")!;
    expect(output.function.parameters.properties.data).toMatchObject({
      properties: { n: { type: "number" } },
      required: ["n"],
    });
  });

  // The accepted `output` is the run's result, and the call settles its step
  // before the run finalizes. The transcript opens on the launch prompt and ends on the call's
  // response: the request the run's stop aborted records nothing.
  it("records an `output` step and folds the output into the run result", async () => {
    let calls = 0;
    const { sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: { modelRetry: false, outputSchema: { type: "object" } },
      respond: () => {
        if (calls++ > 0) return new Response("stop", { status: 400 });
        const chunk = (delta: unknown, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            created: 0,
            model: "gateway-model",
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        const toolCall = {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "output", arguments: JSON.stringify({ data: { ok: true } }) },
        };
        return new Response(
          chunk({ role: "assistant", tool_calls: [toolCall] }, null) +
            chunk({}, "tool_calls") +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    expect(sink.events.some((event) => event.type === "output.emitted")).toBe(false);
    const entries = entriesOf(sink.events);
    expect(entries.slice(0, 2)).toEqual([
      { kind: "message", role: "system", parts: [{ type: "text", content: "Answer briefly." }] },
      { kind: "message", role: "user", parts: [{ type: "text", content: "Say done." }] },
    ]);
    expect(entries.map((e) => (e.kind === "step" ? e.type : e.role))).toEqual([
      "system",
      "user",
      "runtime_ready",
      "assistant",
      "output",
      "tool",
    ]);
    // The run's own stop after `output` aborts the request Pi had started: no message, no failure.
    expect(entries.find((e) => e.kind === "step" && e.type === "output")).toEqual({
      kind: "step",
      type: "output",
      level: "info",
      data: { output: { ok: true } },
    });
    expect(entries[3]).toMatchObject({
      parts: [
        { type: "tool_call", id: "call_1", name: "output", arguments: { data: { ok: true } } },
      ],
      finish_reason: "tool_call",
    });
    expect(sink.finalized?.status).toBe("success");
    expect(sink.finalized?.output).toEqual({ ok: true });
  });
});
