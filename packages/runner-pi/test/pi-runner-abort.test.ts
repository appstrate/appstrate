// SPDX-License-Identifier: Apache-2.0

/**
 * An aborted run starts no model request, whenever the abort lands. Pi's `session.abort()` stops
 * an ACTIVE run only, so an abort landing before a prompt starts its run must be honoured by the
 * runner itself. Each case drives a real {@link PiRunner} session against a local stub and counts
 * the requests the stub received.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import { PiRunner, type PiRunnerOptions } from "../src/index.ts";
import type { ExtensionFactory } from "../src/pi-sdk.ts";
import {
  createCaptureSink,
  makeBundlePackage,
  makeContext,
  makeTestBundle,
  stubGatewayModel,
} from "./helpers.ts";

/** How long a test listens, once the run returned, for a request its session should not send. */
const STRAY_REQUEST_WINDOW_MS = 300;

let requests: string[];
let server: ReturnType<typeof Bun.serve>;

/** An OpenAI-compatible answer: plain text, no tool call. */
function textAnswer(): Response {
  const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: "m" };
  const frames = [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Done." } }] },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    },
  ];
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

beforeEach(() => {
  requests = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.text());
      return textAnswer();
    },
  });
});

afterEach(() => server.stop(true));

async function runAborted(
  controller: AbortController,
  opts: {
    extensionFactories?: ExtensionFactory[];
    onEvent?: (event: RunEvent) => void;
    runner?: Partial<PiRunnerOptions>;
  } = {},
): Promise<void> {
  const sink = createCaptureSink();
  const handle = sink.handle;
  sink.handle = async (event) => {
    opts.onEvent?.(event);
    await handle(event);
  };
  const runner = new PiRunner({
    model: stubGatewayModel("openai-completions")(server.url.origin),
    apiKey: "stub-key",
    systemPrompt: "Answer briefly.",
    task: "Say done.",
    noWorkspace: true,
    modelRetry: false,
    extensionFactories: opts.extensionFactories ?? [],
    toolBudget: null,
    ...opts.runner,
  });
  await runner
    .run({
      bundle: makeTestBundle(makeBundlePackage("@test/abort-run", "0.0.0", "agent", {})),
      context: makeContext(),
      eventSink: sink,
      signal: controller.signal,
    })
    .catch(() => {});
  await Bun.sleep(STRAY_REQUEST_WINDOW_MS);
}

describe("an aborted run starts no model request", () => {
  it("when the abort lands while the session is being built", async () => {
    const controller = new AbortController();
    // Extension factories run inside the session's construction.
    await runAborted(controller, { extensionFactories: [() => controller.abort()] });
    expect(requests).toHaveLength(0);
  });

  it("when the abort lands while the prompt prepares, before Pi starts its run", async () => {
    const controller = new AbortController();
    await runAborted(controller, {
      extensionFactories: [
        (pi) => {
          // `input` is emitted inside `prompt()`, before the run exists.
          pi.on("input", () => {
            controller.abort();
            return { action: "continue" as const };
          });
        },
      ],
    });
    expect(requests).toHaveLength(0);
  });

  it("when the abort lands between the missing-output re-prompt's check and its prompt", async () => {
    const controller = new AbortController();
    let reprompted = false;
    await runAborted(controller, {
      runner: { outputSchema: { type: "object", properties: {} } },
      // The re-prompt's step is recorded after its abort check, before its prompt.
      onEvent: (event) => {
        const read = readTranscriptEntryEvent(event);
        if (read?.ok && read.entry.kind === "step" && read.entry.type === "reprompt") {
          reprompted = true;
          controller.abort();
        }
      },
    });
    expect(reprompted).toBe(true);
    // The first turn only: the corrective one is never sent.
    expect(requests).toHaveLength(1);
  });
});

describe("a run cancelled mid-message", () => {
  it("keeps the partial assistant entry, finish_reason cancelled, before the run ends", async () => {
    // The stub streams one frame of text, then holds the response open until the client leaves.
    await server.stop(true);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "m" };
        const frame = {
          ...base,
          choices: [{ index: 0, delta: { role: "assistant", content: "Partial answer" } }],
        };
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(streamController) {
            streamController.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
            request.signal.addEventListener("abort", () => {
              try {
                streamController.close();
              } catch {
                /* already closed */
              }
            });
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });

    const controller = new AbortController();
    const sink = createCaptureSink();
    const runner = new PiRunner({
      model: stubGatewayModel("openai-completions")(server.url.origin),
      apiKey: "stub-key",
      systemPrompt: "Answer briefly.",
      task: "Say done.",
      noWorkspace: true,
      modelRetry: false,
      extensionFactories: [],
      toolBudget: null,
      onDelta: () => controller.abort(),
    });
    await runner
      .run({
        bundle: makeTestBundle(makeBundlePackage("@test/abort-run", "0.0.0", "agent", {})),
        context: makeContext(),
        eventSink: sink,
        signal: controller.signal,
      })
      .catch(() => {});

    const assistant = sink.events.flatMap((event) => {
      const read = readTranscriptEntryEvent(event);
      return read?.ok && read.entry.kind === "message" && read.entry.role === "assistant"
        ? [read.entry]
        : [];
    });
    expect(assistant).toHaveLength(1);
    expect(assistant[0]).toMatchObject({
      finish_reason: "cancelled",
      parts: [{ type: "text", content: "Partial answer" }],
    });
  });
});
