// SPDX-License-Identifier: Apache-2.0

/**
 * `useTranscript` mounted for real over a fake `fetch`: what a refused stream leaves the reader
 * with, and what a retry shows while it reads again. The DOM globals come from `plain-document.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { NestedRunHostContext, type NestedRunHost } from "../src/transcript/nested-run-host.ts";
import { runTranscriptSource } from "../src/transcript/run-transcript.ts";
import { useRunWork } from "../src/transcript/use-run-work.ts";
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
      { onStreamRejected },
    );
    expect(run.onStreamRejected).toBe(onStreamRejected);
  });
});

describe("useRunWork's stream", () => {
  /** Follows `run_9`, its pages read by `readPage`; `status` says what is known of it. */
  function follow(
    initial: { status: string | undefined; goes: boolean },
    readPage: NestedRunHost["readPage"] = async () => ({ data: [ENTRY], hasMore: false }),
  ) {
    const host: NestedRunHost = { orgId: "org_1", spaceId: "spc_1", readPage };
    let last: ReturnType<typeof useRunWork> | null = null;
    function Probe({ status, goes }: typeof initial) {
      last = useRunWork({ runId: "run_9", spaceId: "spc_1", read: true, status, goes });
      return null;
    }
    const root = createRoot(container());
    const render = (known: typeof initial) =>
      act(() =>
        root.render(
          <NestedRunHostContext value={host}>
            <Probe {...known} />
          </NestedRunHostContext>,
        ),
      );
    render(initial);
    return { read: () => last!, render, unmount: () => act(() => root.unmount()) };
  }

  /** The stream waits for `end()`, `opened()` counting its connections. */
  function heldStream() {
    let opened = 0;
    let end: () => void = () => {};
    globalThis.fetch = (async () => {
      opened += 1;
      await new Promise<void>((resolve) => (end = resolve));
      return endStream();
    }) as unknown as typeof fetch;
    return { opened: () => opened, end: () => end() };
  }

  it("stops a run its host still says goes once its own transcript ends", async () => {
    const stream = heldStream();
    const run = follow({ status: "running", goes: true });
    await until(() => run.read().reading.status === "ready");
    expect(run.read().inFlight).toBe(true);
    stream.end();
    await until(() => run.read().ended);
    expect(run.read().inFlight).toBe(false);
    run.unmount();
  });

  it("is never opened for a run known to be over: what is stored is all of it", async () => {
    const stream = heldStream();
    for (const status of ["success", "failed", "timeout", "cancelled"]) {
      const run = follow({ status, goes: false });
      await until(() => run.read().reading.status === "ready");
      expect(run.read().ended).toBe(true);
      expect(run.read().reading.entries).toHaveLength(1);
      run.unmount();
    }
    expect(stream.opened()).toBe(0);
  });

  it("is opened while nothing says how the run stands", async () => {
    const stream = heldStream();
    const run = follow({ status: undefined, goes: false });
    await until(() => stream.opened() === 1);
    expect(run.read().ended).toBe(false);
    run.unmount();
  });

  it("is kept until the server ends it by a run that ends while followed", async () => {
    const stream = heldStream();
    let pages = 0;
    const run = follow({ status: "running", goes: true }, async () => {
      pages += 1;
      return { data: [ENTRY], hasMore: false };
    });
    await until(() => stream.opened() === 1);
    run.render({ status: "success", goes: false });
    expect(run.read().reading.complete).toBe(false);
    stream.end();
    await until(() => run.read().reading.complete);
    expect(stream.opened()).toBe(1);
    expect(pages).toBe(1);
    run.unmount();
  });

  it("is opened by a run that ends while its first page is read, which may lack its last entries", async () => {
    const stream = heldStream();
    let answer: () => void = () => {};
    const run = follow({ status: "running", goes: true }, async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return { data: [ENTRY], hasMore: false };
    });
    run.render({ status: "success", goes: false });
    answer();
    await until(() => stream.opened() === 1);
    run.unmount();
  });
});
