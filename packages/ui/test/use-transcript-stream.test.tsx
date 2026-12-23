// SPDX-License-Identifier: Apache-2.0

/**
 * `useTranscript` mounted for real over a fake `fetch`: what a refused stream leaves the reader
 * with, and what a retry shows while it reads again. The DOM globals come from `plain-document.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { useNestedRunReading } from "../src/transcript/nested-run-reading.ts";
import type { NestedRunHost } from "../src/transcript/nested-run-host.ts";
import { runTranscriptSource } from "../src/transcript/run-transcript.ts";
import {
  transcriptStreamRefusal,
  useTranscript,
  type TranscriptReading,
  type TranscriptSource,
} from "../src/transcript/use-transcript.ts";
import { installPlainDocument } from "./plain-document.ts";

const container = installPlainDocument();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ENTRY: PublicTranscriptEntry = {
  id: "1",
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: "Bonjour" }],
};

/** The stream answers `respond()` to every connection. */
function streamAnswers(respond: () => Response) {
  globalThis.fetch = (async () => respond()) as unknown as typeof fetch;
}

const endStream = () =>
  new Response("event: end\ndata: {}\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });

function source(over: Partial<TranscriptSource> = {}): TranscriptSource {
  return {
    key: "run_1",
    loadPage: async () => ({ data: [ENTRY], hasMore: false }),
    streamUrl: () => "http://test.invalid/stream",
    ...over,
  };
}

function mount(src: TranscriptSource) {
  let last: TranscriptReading | null = null;
  function Probe() {
    last = useTranscript(src);
    return null;
  }
  const root = createRoot(container());
  act(() => root.render(<Probe />));
  return {
    read: () => last!,
    unmount: () => act(() => root.unmount()),
  };
}

/** Lets the hook's reads settle until `done` holds (bounded). */
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
  }
  expect(done()).toBe(true);
}

describe("useTranscript's stream", () => {
  it("ends complete on the stream's end, every entry held", async () => {
    streamAnswers(endStream);
    const probe = mount(source());
    await until(() => probe.read().complete);
    expect(probe.read().status).toBe("ready");
    expect(probe.read().entries.map((entry) => entry.id)).toEqual(["1"]);
    probe.unmount();
  });

  it("says a refused stream as a failure, its entries kept, and hands the refusal to its host", async () => {
    streamAnswers(() => new Response('{"code":"forbidden"}', { status: 403 }));
    const rejected: number[] = [];
    const probe = mount(source({ onStreamRejected: (res) => rejected.push(res.status) }));
    await until(() => probe.read().status === "error");
    expect(transcriptStreamRefusal(probe.read().error)).toBe(403);
    expect(probe.read().entries).toHaveLength(1);
    expect(rejected).toEqual([403]);
    probe.unmount();
  });

  it("reads a stream answering 404 as a transcript gone, not a failure", async () => {
    streamAnswers(() => new Response("{}", { status: 404 }));
    const probe = mount(source());
    await until(() => probe.read().status === "missing");
    expect(probe.read().error).toBeNull();
    probe.unmount();
  });

  it("keeps the failure said while a retry reads again, until it has read", async () => {
    streamAnswers(() => new Response("{}", { status: 403 }));
    let release: () => void = () => {};
    let calls = 0;
    const probe = mount(
      source({
        loadPage: async () => {
          calls += 1;
          // The retry's page waits until the test lets it through.
          if (calls > 1) await new Promise<void>((resolve) => (release = resolve));
          return { data: [ENTRY], hasMore: false };
        },
      }),
    );
    await until(() => probe.read().status === "error");
    streamAnswers(endStream);
    act(() => probe.read().retry());
    await until(() => calls === 2);
    expect(probe.read().status).toBe("error");
    expect(probe.read().retrying).toBe(true);
    release();
    await until(() => probe.read().complete);
    expect(probe.read().status).toBe("ready");
    expect(probe.read().retrying).toBe(false);
    probe.unmount();
  });
});

describe("useTranscript's message in progress", () => {
  const frame = (event: string, data: object) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  it("retires a message on its stored entry when the settled frame never comes", async () => {
    const stored = {
      id: "2",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "Salut" }],
      message: "m1",
    };
    // The stream stays open: no `end` clears the message in progress before the assertions.
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            frame("partial", {
              turn_id: "trn_1",
              message: "m1",
              seq: 1,
              parts: [{ index: 0, type: "text", content: "Sal" }],
            }) +
              frame("entry", stored) +
              frame("delta", {
                turn_id: "trn_1",
                message: "m1",
                seq: 2,
                type: "text",
                index: 0,
                delta: "ut",
              }) +
              // Read after the delta of m1: once it shows, that delta was handled.
              frame("partial", {
                turn_id: "trn_1",
                message: "m2",
                seq: 1,
                parts: [{ index: 0, type: "text", content: "Suite" }],
              }),
          ),
        );
      },
    });
    streamAnswers(() => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
    const probe = mount(source());
    await until(() => probe.read().live.some((message) => message.message === "m2"));
    expect(probe.read().complete).toBe(false);
    expect(probe.read().live.map((message) => message.message)).toEqual(["m2"]);
    expect(probe.read().entries.map((entry) => entry.id)).toEqual(["1", "2"]);
    probe.unmount();
  });
});

describe("runTranscriptSource", () => {
  it("hands the host every refused response of the run's stream", () => {
    const onStreamRejected = () => {};
    const run = runTranscriptSource(
      "run_1",
      { orgId: "org_1", spaceId: "spc_1" },
      async () => null,
      onStreamRejected,
    );
    expect(run.onStreamRejected).toBe(onStreamRejected);
  });
});

describe("useNestedRunReading", () => {
  it("stops a run its host still says goes once its own transcript ends", async () => {
    let gate: () => void = () => {};
    globalThis.fetch = (async () => {
      await new Promise<void>((resolve) => (gate = resolve));
      return endStream();
    }) as unknown as typeof fetch;
    const host: NestedRunHost = {
      orgId: "org_1",
      spaceId: "spc_1",
      readPage: async () => ({ data: [ENTRY], hasMore: false }),
    };
    let last: ReturnType<typeof useNestedRunReading> | null = null;
    function Probe() {
      last = useNestedRunReading({ runId: "run_9", spaceId: "spc_1", host, goes: true });
      return null;
    }
    const root = createRoot(container());
    act(() => root.render(<Probe />));
    await until(() => last!.reading.status === "ready");
    expect(last!.inFlight).toBe(true);
    gate();
    await until(() => last!.ended);
    expect(last!.inFlight).toBe(false);
    act(() => root.unmount());
  });
});
