// SPDX-License-Identifier: Apache-2.0

/**
 * Every paid model request is counted once: the meter on the model runtime sees each request,
 * Pi's own compaction calls included (a split pass is two requests Pi reports as one merged
 * usage; a summary it discards reports none), and a request Pi also settles as a message is not
 * counted twice. Pi's real `compact()` makes the summary requests.
 */

import { describe, it, expect } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { compact } from "@earendil-works/pi-coding-agent";
import type { ModelCost } from "@appstrate/core/module";
import { createTranscriptDriver, type UsageSnapshot } from "../src/transcript/driver.ts";
import { createModelRequestMeter, type ModelRequestMeter } from "../src/transcript/usage.ts";
import { piTokenCostUsd } from "../src/pi-model.ts";
import { createFakeSession, entriesOf, runAgainstStub, stubGatewayModel } from "./helpers.ts";

type Counts = { input: number; output: number; cacheRead: number; cacheWrite: number };

const COST: ModelCost = {
  input: 0.1,
  output: 0.5,
  cacheRead: 0.01,
  cacheWrite: 0.125,
  tiers: [
    { inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  ],
};

const MODEL = {
  id: "m",
  name: "m",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text"],
  cost: COST,
  contextWindow: 200_000,
  maxTokens: 8_000,
} as const;

function reply(counts: Counts, stopReason: "stop" | "length" | "error" = "stop"): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: `summary ${counts.input}` }],
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: {
      ...counts,
      totalTokens: counts.input + counts.output + counts.cacheRead + counts.cacheWrite,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: piTokenCostUsd(COST, counts),
      },
    },
    stopReason,
    ...(stopReason === "error" ? { errorMessage: "upstream 500" } : {}),
    timestamp: Date.now(),
  } as AssistantMessage;
}

/** A model runtime answering each request with the next scripted reply, metered. */
function meteredRuntime(replies: AssistantMessage[]) {
  const meter = createModelRequestMeter();
  let calls = 0;
  const runtime = {
    streamSimple: () => {
      calls += 1;
      const stream = createAssistantMessageEventStream();
      const message = replies.shift();
      if (!message) throw new Error("no scripted reply left");
      queueMicrotask(() =>
        stream.push(
          message.stopReason === "error"
            ? { type: "error", reason: "error", error: message }
            : { type: "done", reason: message.stopReason as "stop" | "length", message },
        ),
      );
      return stream;
    },
  };
  meter.install(runtime as never);
  return { meter, runtime, calls: () => calls };
}

function driven(meter: ModelRequestMeter) {
  const session = createFakeSession();
  const usages: UsageSnapshot[] = [];
  const driver = createTranscriptDriver(session, {
    requests: meter,
    cost: COST,
    onEntry: () => {},
    onUsage: (snapshot) => {
      usages.push(snapshot);
    },
  });
  return { session, driver, usages };
}

const userMessage = (text: string) => ({
  role: "user" as const,
  content: [{ type: "text" as const, text }],
  timestamp: 0,
});

const FILE_OPS = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };

/** Pi's compaction, its requests sent through the metered runtime. */
function runCompaction(
  runtime: { streamSimple: (...args: never[]) => unknown },
  splitTurn: boolean,
): Promise<unknown> {
  const streamFn = (...args: unknown[]) =>
    (runtime.streamSimple as (...a: unknown[]) => unknown)(...args);
  return compact(
    {
      firstKeptEntryId: "entry_9",
      messagesToSummarize: [userMessage("old history")],
      turnPrefixMessages: splitTurn ? [userMessage("turn prefix")] : [],
      isSplitTurn: splitTurn,
      tokensBefore: 150_000,
      previousSummary: undefined,
      fileOps: FILE_OPS,
      settings: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 20_000 },
    } as never,
    MODEL as never,
    "key",
    undefined,
    undefined,
    undefined,
    undefined,
    streamFn as never,
  );
}

// 120k input: priced at the tier. 60k: base rate. Merged, they would be one 180k request.
const HISTORY: Counts = { input: 120_000, output: 900, cacheRead: 0, cacheWrite: 0 };
const PREFIX: Counts = { input: 60_000, output: 400, cacheRead: 0, cacheWrite: 0 };

describe("model request meter — compaction", () => {
  it("bills each request of a split-turn summary once, each at its own tier", async () => {
    const { meter, runtime, calls } = meteredRuntime([reply(HISTORY), reply(PREFIX)]);
    const { session, driver } = driven(meter);

    const result = (await runCompaction(runtime, true)) as {
      summary: string;
      usage: AssistantMessage["usage"];
    };
    expect(calls()).toBe(2);
    // Pi reports the pass as one merged usage…
    expect(result.usage.input).toBe(180_000);
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: { ...result, firstKeptEntryId: "entry_9", tokensBefore: 150_000 },
    });
    await meter.settled();
    await driver.settle();

    // …billed as the two requests it was: the 60k one at the base rate, never banded.
    expect(driver.usage()).toEqual({
      input_tokens: 180_000,
      output_tokens: 1_300,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      tiers: [
        {
          input_tokens_above: 100_000,
          input_tokens: 120_000,
          output_tokens: 900,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      ],
    });
    expect(driver.cost()).toBeCloseTo(piTokenCostUsd(COST, HISTORY) + piTokenCostUsd(COST, PREFIX));
  });

  it("bills a summary Pi discards: a truncated turn-prefix summary fails the pass", async () => {
    const { meter, runtime } = meteredRuntime([reply(HISTORY), reply(PREFIX, "length")]);
    const { session, driver } = driven(meter);

    await expect(runCompaction(runtime, true)).rejects.toThrow(/incomplete/);
    // A failed pass carries no result.
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: undefined,
    });
    await meter.settled();

    expect(driver.usage()).toMatchObject({ input_tokens: 180_000, output_tokens: 1_300 });
    expect(driver.cost()).toBeCloseTo(piTokenCostUsd(COST, HISTORY) + piTokenCostUsd(COST, PREFIX));
  });

  it("bills a single summary once, the compaction step showing it without counting it", async () => {
    const { meter, runtime } = meteredRuntime([reply(PREFIX)]);
    const { session, driver, usages } = driven(meter);

    const result = (await runCompaction(runtime, false)) as { usage: AssistantMessage["usage"] };
    session.emit({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: { ...result, summary: "s", firstKeptEntryId: "entry_9", tokensBefore: 1 },
    });
    await driver.settle();

    expect(driver.usage()).toMatchObject({ input_tokens: 60_000, output_tokens: 400 });
    expect(usages).toHaveLength(1);
  });
});

describe("model request meter — driver.settleRequests and driver.settle", () => {
  it("settleRequests waits for a request still running, so its usage is read next", async () => {
    const { meter, runtime } = meteredRuntime([reply(PREFIX)]);
    const { driver } = driven(meter);

    // Started, never read by the session: the request settles on a later tick.
    runtime.streamSimple();
    expect(driver.usage()).toMatchObject({ input_tokens: 0 });
    await driver.settleRequests();

    expect(driver.usage()).toMatchObject({ input_tokens: 60_000, output_tokens: 400 });
  });

  it("settle waits for the writes only: a request that never settles does not hold it", async () => {
    const meter = createModelRequestMeter();
    const runtime = { streamSimple: () => createAssistantMessageEventStream() };
    meter.install(runtime as never);
    const { driver } = driven(meter);
    // Never ends: a host that waited on it from settle() would never close its turn.
    runtime.streamSimple();
    let written = false;
    void driver.emitStep("log", "info", { message: "m" }).then(() => {
      written = true;
    });

    await driver.settle();
    expect(written).toBe(true);
  });
});

describe("model request meter — the loop's messages", () => {
  it("counts a request once though the meter and message_end both see it", async () => {
    const message = reply(PREFIX);
    const { meter, runtime } = meteredRuntime([message]);
    const { session, driver, usages } = driven(meter);

    const stream = runtime.streamSimple() as ReturnType<typeof createAssistantMessageEventStream>;
    const settled = await stream.result();
    session.emit({ type: "message_end", message: settled });
    session.emit({ type: "turn_end", message: settled, toolResults: [] });
    await driver.settle();

    expect(driver.usage()).toMatchObject({ input_tokens: 60_000, output_tokens: 400 });
    // The meter's report precedes the session's read of the message.
    expect(usages).toHaveLength(1);
  });

  it("counts a request once when message_end comes first", async () => {
    const message = reply(PREFIX);
    const { meter, runtime } = meteredRuntime([message]);
    const { session, driver } = driven(meter);

    session.emit({ type: "message_end", message });
    runtime.streamSimple();
    await meter.settled();

    expect(driver.usage()).toMatchObject({ input_tokens: 60_000, output_tokens: 400 });
  });

  it("bills a failed request and a request the session never settles as a message", async () => {
    const { meter, runtime } = meteredRuntime([reply(PREFIX, "error"), reply(HISTORY)]);
    const { driver } = driven(meter);

    runtime.streamSimple();
    runtime.streamSimple();
    await meter.settled();

    expect(driver.usage()).toMatchObject({ input_tokens: 180_000, output_tokens: 1_300 });
  });

  it("installs over the host's routing: the session's stream is the one metered", async () => {
    const message = reply(PREFIX);
    const meter = createModelRequestMeter();
    const routed = createAssistantMessageEventStream();
    const runtime = { streamSimple: () => routed };
    meter.install(runtime as never);
    const { driver } = driven(meter);

    const stream = (runtime.streamSimple as () => typeof routed)();
    expect(stream).toBe(routed);
    routed.push({ type: "done", reason: "stop", message });
    await meter.settled();
    expect(driver.usage()).toMatchObject({ input_tokens: 60_000 });
  });
});

describe("model request meter — a run's session", () => {
  it("bills a real Pi request once, though it is metered and settled as a message", async () => {
    const chunk = {
      id: "chatcmpl_1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    };
    const { requests, sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: { modelRetry: false },
      respond: () =>
        new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    });

    expect(requests).toHaveLength(1);
    expect(sink.finalized?.status).toBe("success");
    expect(sink.finalized?.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 });
  });

  it("times a real Pi request to its first token, its headers having come before", async () => {
    const chunk = {
      id: "chatcmpl_1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    };
    const { sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: { modelRetry: false },
      respond: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              // A comment opens the response: no token.
              controller.enqueue(": open\n\n");
              await Bun.sleep(200);
              controller.enqueue(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    });

    const waits = entriesOf(sink.events).flatMap((entry) =>
      entry.kind === "message" && entry.role === "assistant" ? [entry.time_to_first_token_ms] : [],
    );
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(195);
  });
});
