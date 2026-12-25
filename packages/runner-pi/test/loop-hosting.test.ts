// SPDX-License-Identifier: Apache-2.0

/** What a host asks of a loop beyond a run's defaults: how it ends, what is given with its task. */

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { LoopEnding, PiRunnerOptions } from "../src/pi-runner.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import type { SummarizedConversation } from "../src/transcript/given-back.ts";
import {
  createCaptureSink,
  entriesOf,
  runAgainstStub,
  stepsOf,
  stubGatewayModel,
} from "./helpers.ts";
import { sentMessages, wireResponse, type WireAnswer } from "./wire-answers.ts";

type Stub = Partial<Parameters<typeof runAgainstStub>[0]>;

const answers = (answer: WireAnswer) => wireResponse("openai-completions", answer);

/** A run whose host records how it ended, on a `turn_end` step that says so. */
async function hosted(runner: Partial<PiRunnerOptions>, stub: Stub = {}) {
  const endings: LoopEnding[] = [];
  const sink = stub.sink ?? createCaptureSink();
  const run = runAgainstStub({
    model: stubGatewayModel("openai-completions"),
    respond: () => answers({ text: "Done." }),
    ...stub,
    sink,
    runner: {
      noWorkspace: true,
      modelRetry: false,
      turnEnd: (ending) => {
        endings.push(ending);
        return { finish_reason: ending.finishReason };
      },
      ...runner,
    },
  });
  return { run, endings, sink };
}

/** The types of the last `count` steps and messages recorded. */
const closing = (entries: readonly TranscriptEntryBody[], count: number) =>
  entries.slice(-count).map((entry) => (entry.kind === "step" ? entry.type : entry.role));

/** Opens an answer, writes `text`, then never ends it. */
function unfinished(text: string): Response {
  const chunk = JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 0,
    model: "gateway-model",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  });
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${chunk}\n\n`));
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

describe("how a loop ends", () => {
  it("closes the transcript with the host's `turn_end`, and the context the next request carries", async () => {
    const { run, endings, sink } = await hosted(
      {},
      { respond: () => answers({ text: "Done.", promptTokens: 1_200 }) },
    );
    await run;
    expect(endings).toMatchObject([
      { finishReason: "stop", modelCalls: 1, callLimitReached: false },
    ]);
    const { tokens, window, compact_at } = endings[0]!.context!;
    expect(tokens).toBeGreaterThanOrEqual(1_200);
    expect(compact_at).toBeLessThan(window);
    expect(closing(entriesOf(sink.events), 2)).toEqual(["assistant", "turn_end"]);
  });

  it("records no `turn_end` for a host that asks for none", async () => {
    const { run, sink } = await hosted({ turnEnd: undefined });
    await run;
    expect(stepsOf(sink.events, "turn_end")).toEqual([]);
  });

  it("ends on the provider's error, and measures no context a failed call told", async () => {
    const { run, endings, sink } = await hosted(
      {},
      { respond: () => new Response("no", { status: 400 }) },
    );
    await run;
    expect(endings).toMatchObject([{ finishReason: "error", modelCalls: 1 }]);
    expect(endings[0]!.error?.message).toContain("400");
    expect(endings[0]!.context).toBeUndefined();
    expect(sink.finalized?.status).toBe("failed");
  });

  it("answers at the deadline with what was written, as a normal end", async () => {
    const { run, endings, sink } = await hosted(
      { onDeadline: "answer" },
      { respond: () => unfinished("Half an ans"), context: { timeoutSeconds: 0.6 } },
    );
    await run;
    expect(endings.map(({ finishReason }) => finishReason)).toEqual(["deadline"]);
    expect(sink.finalized).toMatchObject({ status: "success", cutAtDeadline: true });
    const entries = entriesOf(sink.events);
    expect(closing(entries, 3)).toEqual(["assistant", "deadline", "turn_end"]);
    expect(JSON.stringify(entries.at(-3))).toContain("Half an ans");
    expect(stepsOf(sink.events, "deadline")[0]?.data).toEqual({ deadline_ms: 600 });
  });

  it("times out by default at the same deadline", async () => {
    const { run, endings, sink } = await hosted(
      {},
      { respond: () => unfinished("Half an ans"), context: { timeoutSeconds: 0.6 } },
    );
    await run;
    expect(endings).toMatchObject([{ finishReason: "deadline", error: { code: "timeout" } }]);
    expect(sink.finalized?.status).toBe("timeout");
    expect(sink.finalized).not.toHaveProperty("cutAtDeadline");
    expect(stepsOf(sink.events, "deadline")).toEqual([]);
  });

  it("tells a stop from a deadline, and rethrows it", async () => {
    const stop = new AbortController();
    const { run, endings, sink } = await hosted(
      { onDeadline: "answer", onDelta: () => stop.abort(new Error("stopped by its reader")) },
      {
        respond: () => unfinished("Half an ans"),
        context: { timeoutSeconds: 60 },
        signal: stop.signal,
      },
    );
    await expect(run).rejects.toThrow();
    expect(endings.map(({ finishReason }) => finishReason)).toEqual(["cancelled"]);
    expect(closing(entriesOf(sink.events), 1)).toEqual(["turn_end"]);
    expect(sink.finalizeCalls).toBe(0);
  });

  it("says a loop that threw as its host words it", async () => {
    const { run, endings, sink } = await hosted({
      createAgentSession: () => Promise.reject(new Error("no session")),
      describeFailure: () => ({ code: "broken", message: "It broke." }),
    });
    await run;
    expect(endings).toEqual([
      {
        finishReason: "error",
        error: { code: "broken", message: "It broke." },
        modelCalls: 0,
        callLimitReached: false,
      },
    ]);
    expect(sink.finalized).toMatchObject({
      status: "failed",
      error: { code: "broken", message: "It broke." },
    });
  });
});

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const withImages = (origin: string) => ({
  ...stubGatewayModel("openai-completions")(origin),
  input: ["text" as const, "image" as const],
});

describe("what is given with a loop's task", () => {
  const attachments = {
    images: [{ type: "image" as const, mimeType: "image/png", data: PIXEL }],
    texts: ["[Attached file: plan.png]"],
  };

  it("reaches the model beside the task, its images as given, and no entry", async () => {
    const { run, sink } = await hosted({ task: "Read it.", attachments }, { model: withImages });
    const { requests } = await run;
    const sent = sentMessages(requests[0]!.body)[0]!;
    expect(sent).toContain("[Attached file: plan.png]\\n\\nRead it.");
    expect(sent).toContain(PIXEL);
    expect(
      entriesOf(sink.events).find((entry) => entry.kind === "message" && entry.role === "user"),
    ).toMatchObject({ parts: [{ type: "text", content: "Read it." }] });
    expect(JSON.stringify(sink.events)).not.toContain(PIXEL);
  });

  it("is withheld once its provider refuses it, and the loop goes on", async () => {
    const withheld: unknown[] = [];
    const { run, sink } = await hosted(
      { attachments, onFilesWithheld: (kinds) => withheld.push([...kinds]) },
      {
        model: withImages,
        respond: ({ body }) =>
          body.includes(PIXEL)
            ? Response.json(
                { error: { message: "Invalid image: could not process image", code: 400 } },
                { status: 400 },
              )
            : answers({ text: "Done." }),
      },
    );
    const { requests } = await run;
    expect(requests).toHaveLength(2);
    expect(withheld).toEqual([["image"]]);
    expect(sink.finalized?.status).toBe("success");
  });

  it("records no entry for a task the transcript already holds", async () => {
    const { run, sink } = await hosted({ taskEntryId: "entry_1" });
    const { requests } = await run;
    expect(sentMessages(requests[0]!.body)[0]).toContain("Say done.");
    expect(
      entriesOf(sink.events).filter((entry) => entry.kind === "message" && entry.role === "user"),
    ).toEqual([]);
  });

  it("keeps the sections Pi adds to the prompt for a host that asks for them", async () => {
    const instructions = async (runner: Partial<PiRunnerOptions>) => {
      const { requests } = await (await hosted(runner)).run;
      return (JSON.parse(requests[0]!.body) as { messages: Array<{ content: unknown }> })
        .messages[0]!.content;
    };
    const alone = await instructions({});
    const withSections = await instructions({ piPromptSections: true });
    expect(alone).toBe("Answer briefly.");
    expect(String(withSections)).toStartWith("Answer briefly.");
    expect(String(withSections).length).toBeGreaterThan(String(alone).length);
  });
});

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

describe("what a host gives back beside a summary", () => {
  const smallWindow = (origin: string) => ({
    ...stubGatewayModel("openai-completions")(origin),
    contextWindow: 64_000,
    maxTokens: 4_096,
  });
  const calls = (id: string, size: number, promptTokens: number) =>
    answers({ calls: [{ id, name: "echo", arguments: { size } }], promptTokens });

  it("is chosen from the conversation as stored, for the next request, and counted", async () => {
    const seen: SummarizedConversation[] = [];
    const queue = [
      () => calls("call_a", 90_000, 1_000),
      () => calls("call_b", 10, 61_000),
      // The history before the turn, then the start of the turn itself.
      () => answers({ text: "Goal: rain." }),
      () => answers({ text: "One long echo." }),
      () => new Response("no", { status: 400 }),
    ];
    const history: TranscriptEntry[] = [
      {
        id: "h1",
        turn_id: "run_0",
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: "Before." }],
      },
    ];
    const giveBack = (conversation: SummarizedConversation) => {
      seen.push({ ...conversation, entries: [...conversation.entries] });
      return { text: "The skill, word for word.", tokens: 7_000 };
    };
    const { run, endings } = await hosted(
      {
        extensionFactories: [echo],
        giveBack,
        history: { entries: history, host: { byRunningModel: () => true } },
      },
      { model: smallWindow, respond: () => queue.shift()!() },
    );
    const { requests } = await run;
    const afterSummary = sentMessages(requests[4]!.body);
    expect(afterSummary[0]).toContain("Goal: rain.");
    expect(afterSummary[1]).toContain("The skill, word for word.");
    expect(
      requests
        .slice(0, 4)
        .map(({ body }) => body)
        .join(),
    ).not.toContain("The skill, word for word.");

    expect(seen).toHaveLength(1);
    expect(seen[0]!.entries[0]!.id).toBe("h1");
    expect(seen[0]!.checkpoint.text).toContain("Goal: rain.");
    expect(seen[0]!.room).toBeGreaterThan(0);
    expect(endings[0]!.context?.tokens).toBe(seen[0]!.checkpoint.tokensAfter + 7_000);
  });
});
