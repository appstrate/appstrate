// SPDX-License-Identifier: Apache-2.0

/** A run that starts from the conversation of earlier runs, and what a summary gives back to any run. */

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { PiRunnerOptions } from "../src/pi-runner.ts";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { sentMessages, wireResponse } from "./wire-answers.ts";
import {
  createCaptureSink,
  entriesOf,
  holdTimers,
  runAgainstStub,
  stepsOf,
  stubGatewayModel,
  type StubRequest,
} from "./helpers.ts";

const PROMPT = "Follow the house rules.";
const TASK = ["## User Input\n\n- **topic**: rain", `---\n\n${PROMPT}`];

/** `size` characters by its argument: what makes a tool result long. */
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

interface Answer {
  text?: string;
  /** The size `echo` is called with, under the call id `id`. */
  call?: { id: string; size: number };
  promptTokens?: number;
}

const streamed = ({ call, ...answer }: Answer): Response =>
  wireResponse("openai-completions", {
    ...answer,
    ...(call ? { calls: [{ id: call.id, name: "echo", arguments: { size: call.size } }] } : {}),
  });

interface WireMessage {
  role: string;
  content: unknown;
}
const messagesOf = (request: StubRequest): WireMessage[] =>
  (JSON.parse(request.body) as { messages: WireMessage[] }).messages;
const textOf = ({ content }: WireMessage): string =>
  typeof content === "string"
    ? content
    : ((content ?? []) as Array<{ text?: string }>).map(({ text }) => text ?? "").join("");
const conversation = ({ body }: StubRequest) => sentMessages(body);

const stored = (events: readonly RunEvent[], turn: string, from = 0): TranscriptEntry[] =>
  entriesOf(events).map((entry, at) => ({ ...entry, id: String(from + at + 1), turn_id: turn }));

const numbered = (...bodies: TranscriptEntryBody[]): TranscriptEntry[] =>
  bodies.map((body, at) => ({ ...body, id: String(at + 1), turn_id: "run_1" }));

/** Summarized at some 59,900 tokens, 20,000 of them kept. */
const smallWindow = (origin: string) => ({
  ...stubGatewayModel("openai-completions")(origin),
  contextWindow: 64_000,
  maxTokens: 4_096,
});

async function run(
  answers: Answer[],
  runner: Partial<Omit<PiRunnerOptions, "model">> = {},
  stub: Pick<Parameters<typeof runAgainstStub>[0], "sink" | "signal"> = {},
) {
  const queue = [...answers];
  return runAgainstStub({
    ...stub,
    model: smallWindow,
    respond: () => streamed(queue.shift() ?? { text: "Done." }),
    runner: {
      noWorkspace: true,
      extensionFactories: [echo],
      modelRetry: false,
      task: TASK,
      agentPrompt: PROMPT,
      ...runner,
    },
  });
}

/** Two long steps, then a request over the threshold: Pi summarizes all but the last call. */
const SUMMARIZED: Answer[] = [
  { call: { id: "call_a", size: 90_000 }, promptTokens: 1_000 },
  { call: { id: "call_b", size: 10 }, promptTokens: 61_000 },
  { text: "Goal: rain." },
  { text: "First answer.", promptTokens: 23_000 },
];

/** The entry the run's summary says its kept history starts at. */
const keptEntry = (events: readonly RunEvent[]): TranscriptEntry | undefined => {
  const [step] = stepsOf(events, "compaction");
  return stored(events, "run_1").find(({ id }) => id === step?.data.kept_from_entry_id);
};

/** What a summary of {@link SUMMARIZED} keeps from: after the instructions, the task, the start, `call_a` and its result. */
const KEPT_ENTRY = "6";
const RECEIPT_WAIT_MS = 10_000;

/** A store that answers at once, but for the entry the summary keeps from. */
const answeringForKept = (answer: (receipt: EventReceipt) => Promise<EventReceipt>) =>
  createCaptureSink(async (entryId) =>
    entryId === KEPT_ENTRY ? answer({ entryId }) : { entryId },
  );

const host = { byRunningModel: () => true };

describe("a run's task", () => {
  it("is one message for the model, and a text part each on the transcript", async () => {
    const { requests, sink } = await run([]);
    expect(
      messagesOf(requests[0]!)
        .filter(({ role }) => role === "user")
        .map(textOf),
    ).toEqual([TASK.join("\n\n")]);
    expect(entriesOf(sink.events)[1]).toEqual({
      kind: "message",
      role: "user",
      parts: TASK.map((content) => ({ type: "text", content })),
    });
  });
});

describe("a run's first request", () => {
  it("does not wait for the store to answer for the messages before it", async () => {
    const answering = Promise.withResolvers<void>();
    const { sink } = await run(
      [],
      { onDelta: () => answering.resolve() },
      {
        sink: createCaptureSink(async (entryId) => {
          await answering.promise;
          return { entryId };
        }),
      },
    );
    expect(
      entriesOf(sink.events).map((entry) => (entry.kind === "step" ? entry.type : entry.role)),
    ).toEqual(["system", "user", "runtime_ready", "assistant"]);
  });
});

describe("a run that continues a conversation", () => {
  it("sends the requests of the turns before it, then its own message", async () => {
    const first = await run([{ call: { id: "call_a", size: 3 } }, { text: "First answer." }]);
    const next = await run([], {
      task: ["## Launch\n\nGo on."],
      history: { entries: stored(first.sink.events, "run_1"), host },
    });
    const before = conversation(first.requests.at(-1)!);
    const sent = conversation(next.requests[0]!);
    expect(sent.slice(0, before.length)).toEqual(before);
    expect(sent.slice(before.length).map((message) => textOf(JSON.parse(message)))).toEqual([
      "First answer.",
      "## Launch\n\nGo on.",
    ]);
    // The earlier turns stay where they are: the run records its own entries alone.
    expect(JSON.stringify(entriesOf(next.sink.events))).not.toContain("First answer.");
  });
});

describe("a summary", () => {
  it("is followed by the agent's prompt, which the transcript never holds as said", async () => {
    const { requests, sink } = await run(SUMMARIZED);
    expect(requests).toHaveLength(4);
    const texts = messagesOf(requests[3]!).map(textOf);
    const at = texts.findIndex((text) => text.includes("Goal: rain."));
    expect(texts[at + 1]).toEndWith(`\n\n${PROMPT}`);
    expect(texts.join("").split(PROMPT)).toHaveLength(2);
    // The request that summarizes reads the conversation, not what is given back.
    expect(requests[2]!.body.split(PROMPT)).toHaveLength(2);
    const said = entriesOf(sink.events).filter(
      (entry) => entry.kind === "message" && entry.role === "user",
    );
    expect(said).toHaveLength(1);
  });

  it("names on the transcript the entry its kept history starts at", async () => {
    const { sink } = await run(SUMMARIZED);
    expect(keptEntry(sink.events)).toMatchObject({
      role: "assistant",
      parts: [{ type: "tool_call", id: "call_b" }],
    });
    const [step] = stepsOf(sink.events, "compaction");
    expect(step?.data).not.toHaveProperty("first_kept_entry_id");
  });

  describe("while the store has yet to answer for that entry", () => {
    const callOf = (events: readonly RunEvent[]) => {
      const kept = keptEntry(events);
      if (kept?.kind !== "message" || kept.role !== "assistant") return undefined;
      return kept.parts.find((part) => part.type === "tool_call")?.id;
    };
    /** The summary's own step, and the entry after it: neither lost, nor out of order. */
    const lastEntries = (events: readonly RunEvent[]) =>
      entriesOf(events)
        .slice(-2)
        .map((entry) => (entry.kind === "step" ? entry.type : entry.role));

    it("waits for it", async () => {
      const sink = answeringForKept((receipt) => Bun.sleep(150).then(() => receipt));
      const { requests } = await run(SUMMARIZED, {}, { sink });
      expect(callOf(sink.events)).toBe("call_b");
      expect(requests).toHaveLength(4);
      expect(lastEntries(sink.events)).toEqual(["compaction", "assistant"]);
    });

    it("names the entry before it once the store has failed", async () => {
      const sink = answeringForKept(async () => Promise.reject(new Error("store down")));
      await run(SUMMARIZED, {}, { sink });
      expect(callOf(sink.events)).toBe("call_a");
      expect(sink.finalized?.status).toBe("success");
    });

    it("goes on without a store that stalls", async () => {
      const stalled = Promise.withResolvers<void>();
      const sink = answeringForKept((receipt) => stalled.promise.then(() => receipt));
      const timers = holdTimers();
      try {
        const running = run(SUMMARIZED, {}, { sink });
        while (!timers.armed(RECEIPT_WAIT_MS)) await Bun.sleep(5);
        expect(stepsOf(sink.events, "compaction")).toEqual([]);
        timers.fire(RECEIPT_WAIT_MS);
        while (lastEntries(sink.events)[1] !== "assistant") await Bun.sleep(5);
        expect(callOf(sink.events)).toBe("call_a");
        stalled.resolve();
        await running;
        expect(sink.finalized?.status).toBe("success");
      } finally {
        timers.restore();
      }
    });

    it("keeps the summary of a run cancelled meanwhile", async () => {
      const cancel = new AbortController();
      const sink = answeringForKept(() => new Promise(() => {}));
      const timers = holdTimers();
      try {
        const running = run(SUMMARIZED, {}, { sink, signal: cancel.signal });
        while (!timers.armed(RECEIPT_WAIT_MS)) await Bun.sleep(5);
        cancel.abort(new Error("cancelled"));
        await expect(running).rejects.toThrow("cancelled");
        expect(callOf(sink.events)).toBe("call_a");
        expect(sink.finalizeCalls).toBe(0);
      } finally {
        timers.restore();
      }
    });
  });

  it("goes on in the next run as this one left it, the prompt beside it", async () => {
    const first = await run(SUMMARIZED);
    const next = await run([], {
      task: ["Go on."],
      history: { entries: stored(first.sink.events, "run_1"), host },
    });
    const before = conversation(first.requests[3]!);
    expect(conversation(next.requests[0]!).slice(0, before.length)).toEqual(before);
    expect(next.requests[0]!.body.split(PROMPT)).toHaveLength(2);
  });

  it("gives back no prompt its kept history still holds", async () => {
    const entries = numbered(
      { kind: "message", role: "user", parts: TASK.map((content) => ({ type: "text", content })) },
      { kind: "message", role: "assistant", parts: [{ type: "text", content: "Yes." }] },
      {
        kind: "step",
        type: "compaction",
        level: "info",
        data: { summary: "Goal: rain.", tokens_before: 60_000, kept_from_entry_id: "1" },
      },
    );
    const { requests } = await run([], { task: ["Go on."], history: { entries, host } });
    expect(requests[0]!.body).toContain("Goal: rain.");
    expect(requests[0]!.body.split(PROMPT)).toHaveLength(2);
  });

  it("gives back the start of a prompt too long for the room it left, and says so", async () => {
    const long = `Rules: ${"obey ".repeat(40_000)}`;
    const { requests } = await run(SUMMARIZED, { task: [long], agentPrompt: long });
    const given = messagesOf(requests[3]!)
      .map(textOf)
      .find((text) => text.includes("Rules: "))!;
    expect(given).toContain("Only their start fits");
    // At most half of what is left between what was kept and the next summary: under 20,000 tokens.
    expect(given.length).toBeGreaterThan(40_000);
    expect(given.length).toBeLessThan(80_000);
  });
});
