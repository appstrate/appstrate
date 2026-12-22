// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  entriesOf,
  offeredTools,
  runAgainstStub,
  stubGatewayModel,
  toolCallTurn,
} from "./helpers.ts";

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
        return toolCallTurn({ name: "output", args: { data: { ok: true } } });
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

  // A model often writes its deliverable and calls `output` in one message.
  it("lets the calls made beside `output` finish, and asks the model nothing more", async () => {
    let written = false;
    const { requests, sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: {
        modelRetry: false,
        outputSchema: { type: "object" },
        extensionFactories: [
          (pi) => {
            pi.registerTool({
              name: "write_report",
              label: "write_report",
              description: "Writes the report.",
              parameters: { type: "object", properties: {} },
              async execute(_id, _args, signal) {
                await Bun.sleep(50);
                signal?.throwIfAborted();
                written = true;
                return { content: [{ type: "text", text: "Written" }], details: {} };
              },
            });
          },
        ],
      },
      respond: () =>
        toolCallTurn(
          { name: "output", args: { data: { ok: true } } },
          { name: "write_report", args: {} },
        ),
    });

    expect(written).toBe(true);
    expect(requests).toHaveLength(1);
    const responses = entriesOf(sink.events).flatMap((entry) =>
      entry.kind === "message" && entry.role === "tool" ? entry.parts : [],
    );
    expect(responses).toMatchObject([
      { id: "call_1", is_error: false },
      { id: "call_2", is_error: false },
    ]);
    expect(sink.finalized?.status).toBe("success");
    expect(sink.finalized?.output).toEqual({ ok: true });
  });
});
