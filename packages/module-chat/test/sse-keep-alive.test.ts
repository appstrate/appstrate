// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { createUIMessageStream, createUIMessageStreamResponse, parseJsonEventStream } from "ai";
import { uiMessageChunkSchema } from "ai";
import {
  createInMemoryResumableStreamStore,
  createResumableStreamContext,
} from "assistant-stream/resumable";
import { finalizeChatStream } from "../src/finalize-stream.ts";
import { SSE_KEEP_ALIVE_INTERVAL_MS, withSseKeepAlive } from "../src/sse-keep-alive.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const COMMENT = ": keep-alive\n\n";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A source the test feeds by hand. */
function manualSource() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    wasCancelled: () => cancelled,
  };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return collect(stream).done;
}

/**
 * Read `stream` in the background. `seen` waits for what has been read so far
 * to satisfy a predicate — the tests wait for a comment to ARRIVE rather than
 * sleep for a multiple of the interval, which a loaded event loop falsifies.
 */
function collect(stream: ReadableStream<Uint8Array>) {
  let text = "";
  let wake: (() => void) | undefined;
  const done = (async () => {
    const reader = stream.getReader();
    for (;;) {
      const { done: ended, value } = await reader.read();
      if (ended) return text;
      text += decoder.decode(value, { stream: true });
      wake?.();
    }
  })();
  return {
    done,
    text: () => text,
    seen: async (predicate: (text: string) => boolean): Promise<void> => {
      while (!predicate(text)) await new Promise<void>((r) => (wake = r));
    },
  };
}

const comments = (text: string): number => text.split(COMMENT).length - 1;

describe("withSseKeepAlive", () => {
  it("stays under the shortest idle timeout a deployment is known to sit behind", () => {
    // Bun's own (255 s, apps/api/src/index.ts) and Cloudflare's proxy read timeout (125 s).
    expect(SSE_KEEP_ALIVE_INTERVAL_MS).toBeLessThan(125_000 / 2);
  });

  it("writes a comment through a silence, again and again, and leaves the payload untouched", async () => {
    const source = manualSource();
    const reading = collect(withSseKeepAlive(source.stream, { intervalMs: 10 }));

    source.write("data: one\n\n");
    // A silence several intervals long: the timer re-arms after each comment.
    await reading.seen((text) => comments(text) >= 3);
    source.write("data: two\n\n");
    source.close();

    const out = await reading.done;
    const [before, after] = out.split("data: two\n\n");
    expect(before!.startsWith("data: one\n\n")).toBe(true);
    // Nothing follows the last frame: the timer died with the stream.
    expect(after).toBe("");
    expect(out.replaceAll(COMMENT, "")).toBe("data: one\n\ndata: two\n\n");
  });

  it("writes no comment while bytes flow faster than the interval", async () => {
    const source = manualSource();
    const reading = collect(withSseKeepAlive(source.stream, { intervalMs: 5_000 }));
    for (let i = 0; i < 5; i++) {
      source.write(`data: ${i}\n\n`);
      await sleep(5);
    }
    source.close();
    expect(comments(await reading.done)).toBe(0);
  });

  it("writes a comment before the first frame (a turn silent from its start)", async () => {
    const source = manualSource();
    const reading = collect(withSseKeepAlive(source.stream, { intervalMs: 10 }));
    await reading.seen((text) => comments(text) >= 1);
    source.write("data: late\n\n");
    source.close();
    const out = await reading.done;
    expect(out.startsWith(COMMENT)).toBe(true);
    expect(out.endsWith("data: late\n\n")).toBe(true);
  });

  it("never writes inside a frame cut across two chunks", async () => {
    const FRAME = 'data: {"type":"text-delta"}\n\n';
    const source = manualSource();
    const reading = collect(withSseKeepAlive(source.stream, { intervalMs: 10 }));
    // A resumed stream's chunks are store batches: a frame can be cut anywhere,
    // even between the two line feeds that end it. Each pause outlasts the
    // interval several times over.
    source.write('data: {"type":"text-del');
    await sleep(60);
    source.write('ta"}\n');
    await sleep(60);
    expect(comments(reading.text())).toBe(0);
    source.write("\n");
    // Comments resume once the frame is complete.
    await reading.seen((text) => comments(text) >= 1);
    source.close();
    const out = await reading.done;
    expect(out.startsWith(FRAME)).toBe(true);
    expect(out.replaceAll(COMMENT, "")).toBe(FRAME);
  });

  it("does not pile comments up for a reader that is not draining", async () => {
    const source = manualSource();
    const reader = withSseKeepAlive(source.stream, { intervalMs: 5 }).getReader();
    await sleep(100); // many intervals, nothing read
    source.write("data: x\n\n");
    source.close();
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    // One comment fits the queue of an idle reader; the rest were skipped.
    expect(comments(out)).toBeLessThanOrEqual(1);
    expect(out.replaceAll(COMMENT, "")).toBe("data: x\n\n");
  });

  it("cancels the source and stops writing when the reader leaves", async () => {
    const source = manualSource();
    const reader = withSseKeepAlive(source.stream, { intervalMs: 5 }).getReader();
    source.write("data: x\n\n");
    await reader.read();
    await reader.cancel();
    expect(source.wasCancelled()).toBe(true);
    await sleep(30); // a timer still armed would throw on the cancelled controller
  });

  it("propagates a source error", async () => {
    const boom = new Error("boom");
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw boom;
      },
    });
    await expect(readAll(withSseKeepAlive(source, { intervalMs: 10 }))).rejects.toBe(boom);
  });
});

describe("finalizeChatStream — keep-alive", () => {
  it("keeps the client's stream alive through a silent tool wait, and records none of it", async () => {
    let releaseEngine!: () => void;
    const commentSeen = new Promise<void>((r) => (releaseEngine = r));
    const store = createInMemoryResumableStreamStore();
    const resumableContext = createResumableStreamContext({ store });
    const streamId = crypto.randomUUID();

    const engineResponse = createUIMessageStreamResponse({
      stream: createUIMessageStream({
        execute: async ({ writer }) => {
          writer.write({ type: "start", messageId: "asst_wait" });
          writer.write({ type: "text-start", id: "t" });
          writer.write({ type: "text-delta", id: "t", delta: "before" });
          // A `run_and_wait` holding its tool call: nothing is written until the
          // client has been sent a comment.
          await commentSeen;
          writer.write({ type: "text-delta", id: "t", delta: " after" });
          writer.write({ type: "text-end", id: "t" });
          writer.write({ type: "finish" });
        },
      }),
    });

    const res = await finalizeChatStream({
      engineResponse,
      streamId,
      resumableContext,
      keepAliveIntervalMs: 10,
      recordingGraceMs: 60_000,
    });
    // The recording, read while the turn is live, as a resumed client would.
    const resumed = await resumableContext.resume(streamId);
    const client = collect(res.body!);
    const replay = collect(resumed!);
    await client.seen((text) => comments(text) >= 1);
    releaseEngine();
    const [live, recorded] = await Promise.all([client.done, replay.done]);

    expect(live).toContain(COMMENT);
    expect(recorded).not.toContain(COMMENT);
    expect(live.replaceAll(COMMENT, "")).toBe(recorded);

    // What the AI SDK client parses out of the kept-alive bytes is the turn, whole.
    const chunks: unknown[] = [];
    const parsed = parseJsonEventStream({
      stream: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(live));
          c.close();
        },
      }),
      schema: uiMessageChunkSchema,
    });
    for await (const part of parsed as unknown as AsyncIterable<{
      success: boolean;
      value: unknown;
    }>) {
      expect(part.success).toBe(true);
      chunks.push(part.value);
    }
    const deltas = chunks
      .filter(
        (c): c is { type: "text-delta"; delta: string } =>
          (c as { type: string }).type === "text-delta",
      )
      .map((c) => c.delta);
    expect(deltas.join("")).toBe("before after");
  });
});
