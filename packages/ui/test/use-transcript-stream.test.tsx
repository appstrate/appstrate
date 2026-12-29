// SPDX-License-Identifier: Apache-2.0

/**
 * `useTranscript` mounted for real over a fake `fetch`: what a refused stream leaves the reader
 * with, and what a retry shows while it reads again. The DOM globals come from `plain-document.ts`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { NestedRunHostContext, type NestedRunHost } from "../src/transcript/nested-run-host.ts";
import { runTranscriptSource } from "../src/transcript/run-transcript.ts";
import { NestedRunBlock } from "../src/transcript/nested-run.tsx";
import { runCallOf } from "../src/transcript/run-call.ts";
import { transcriptItems, type ToolCallItem } from "../src/transcript/transcript-rows.ts";
import { useRunWork } from "../src/transcript/use-run-work.ts";
import {
  createTranscriptHolder,
  PATH_CHANGED,
  TranscriptHolderContext,
  transcriptStreamRefusal,
  useTranscript,
  type TranscriptReading,
  type TranscriptSource,
} from "../src/transcript/use-transcript.ts";
import { elementsOf, installPlainDocument } from "./plain-document.ts";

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

describe("useTranscript on a path that changed", () => {
  const entry = (id: string) => ({ ...ENTRY, id });
  const ids = (probe: ReturnType<typeof mount>) => probe.read().entries.map(({ id }) => id);
  const openStream = () =>
    new Response(new ReadableStream({ start: () => {} }), {
      headers: { "Content-Type": "text/event-stream" },
    });

  /** The stored transcript, by page of two: `path` is the one the server now holds. */
  function pages(path: { ids: string[] }) {
    const asked: (string | null)[] = [];
    const loadPage = async (after: string | null) => {
      asked.push(after);
      if (after !== null && !path.ids.includes(after)) return PATH_CHANGED;
      const from = after === null ? 0 : path.ids.indexOf(after) + 1;
      const data = path.ids.slice(from, from + 2).map(entry);
      return { data, hasMore: from + 2 < path.ids.length };
    };
    return { asked, loadPage };
  }

  it("reads again from the start on the stream's path_changed, what is held kept until then", async () => {
    const path = { ids: ["1", "2", "3"] };
    const { asked, loadPage } = pages(path);
    let connections = 0;
    let change: () => void = () => {};
    globalThis.fetch = (async () => {
      connections += 1;
      if (connections > 1) return openStream();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          change = () => {
            controller.enqueue(new TextEncoder().encode("event: path_changed\ndata: {}\n\n"));
            controller.close();
          };
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const seen: string[] = [];
    let release: () => void = () => {};
    let held = false;
    const probe = mount(
      source({
        loadPage: async (after) => {
          if (held) await new Promise<void>((resolve) => (release = resolve));
          return loadPage(after);
        },
      }),
    );
    await until(() => connections === 1);
    expect(ids(probe)).toEqual(["1", "2", "3"]);

    path.ids = ["1", "7", "8", "9"];
    held = true;
    asked.length = 0;
    act(() => change());
    for (let page = 0; page < 2; page++) {
      const before = release;
      await until(() => release !== before);
      seen.push(ids(probe).join(), probe.read().status);
      release();
    }
    await until(() => connections === 2);
    expect(asked).toEqual([null, "7"]);
    // Never a mix of both paths, nor an empty thread between them.
    expect(seen).toEqual(["1,2,3", "ready", "1,2,3", "ready"]);
    expect(ids(probe)).toEqual(["1", "7", "8", "9"]);
    probe.unmount();
  });

  it("reads again from the start when the entry it resumes after is of another path", async () => {
    const path = { ids: ["1", "2"] };
    const { asked, loadPage } = pages(path);
    streamAnswers(() => new Response("{}", { status: 403 }));
    const probe = mount(source({ loadPage }));
    await until(() => probe.read().status === "error");
    path.ids = ["1", "5"];
    streamAnswers(openStream);
    act(() => probe.read().retry());
    await until(() => probe.read().status === "ready");
    expect(asked).toEqual([null, "2", null]);
    expect(ids(probe)).toEqual(["1", "5"]);
    probe.unmount();
  });

  it("reads once a change its stream and its reader both tell, and says when it has", async () => {
    const path = { ids: ["1", "2"] };
    const { asked, loadPage } = pages(path);
    streamAnswers(openStream);
    const probe = mount(source({ loadPage }));
    await until(() => probe.read().status === "ready");
    path.ids = ["1", "7", "8"];
    asked.length = 0;
    const held: string[] = [];
    const say = (entries: readonly PublicTranscriptEntry[]) =>
      void held.push(entries.map(({ id }) => id).join());
    act(() => {
      void probe.read().reload().then(say);
      void probe.read().reload().then(say);
    });
    await until(() => held.length === 2);
    expect(held).toEqual(["1,7,8", "1,7,8"]);
    expect(asked).toEqual([null, "7"]);

    // Done: the next change is read again.
    path.ids = ["1", "9"];
    act(() => void probe.read().reload());
    await until(() => ids(probe).join() === "1,9");
    probe.unmount();
  });

  it("ends a reading that failed on what was held, and reads again when asked", async () => {
    const path = { ids: ["1", "2"] };
    const { loadPage } = pages(path);
    let fails = false;
    streamAnswers(openStream);
    const probe = mount(
      source({
        loadPage: async (after) => {
          if (fails) throw Object.assign(new Error("refused"), { status: 403 });
          return loadPage(after);
        },
      }),
    );
    await until(() => probe.read().status === "ready");
    path.ids = ["1", "7"];
    fails = true;
    let held: string | null = null;
    act(
      () =>
        void probe
          .read()
          .reload()
          .then((entries) => (held = entries.map(({ id }) => id).join())),
    );
    await until(() => held !== null);
    expect(held!).toBe("1,2");
    expect(probe.read().status).toBe("error");
    fails = false;
    act(() => void probe.read().reload());
    await until(() => ids(probe).join() === "1,7");
    probe.unmount();
  });
});

describe("a transcript below a holder", () => {
  /** What shows `src` twice, once or not at all. */
  function shown(src: TranscriptSource) {
    const readings: TranscriptReading[] = [];
    function Probe({ at }: { at: number }) {
      readings[at] = useTranscript(src);
      return null;
    }
    const holder = createTranscriptHolder();
    const root = createRoot(container());
    const show = (count: number) =>
      act(() =>
        root.render(
          <TranscriptHolderContext value={holder}>
            {Array.from({ length: count }, (_, at) => (
              <Probe key={at} at={at} />
            ))}
          </TranscriptHolderContext>,
        ),
      );
    return { readings, show, unmount: () => act(() => root.unmount()) };
  }

  it("is read once for all that show it, and not again when it comes back whole", async () => {
    streamAnswers(endStream);
    let pages = 0;
    const loadPage = async () => {
      pages += 1;
      return { data: [ENTRY], hasMore: false };
    };
    const { readings, show, unmount } = shown(source({ loadPage }));
    show(2);
    await until(() => readings.every(({ complete }) => complete));
    expect(readings[0]!.entries).toBe(readings[1]!.entries);
    show(0);
    readings.length = 0;
    show(1);
    // Held already: no loading state to pass through.
    expect(readings[0]).toMatchObject({ status: "ready", entries: [ENTRY] });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
    expect(pages).toBe(1);
    unmount();
  });

  it("goes on from what it holds when it left before its end", async () => {
    globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
    const asked: (string | null)[] = [];
    const loadPage = async (after: string | null) => {
      asked.push(after);
      return { data: after === null ? [ENTRY] : [], hasMore: false };
    };
    const { readings, show, unmount } = shown(source({ loadPage }));
    show(1);
    await until(() => readings[0]?.status === "ready");
    show(0);
    show(1);
    expect(readings[0]!.entries).toEqual([ENTRY]);
    await until(() => readings[0]!.status === "ready");
    expect(asked).toEqual([null, "1"]);
    unmount();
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
    function Probe(known: typeof initial) {
      last = useRunWork({ runId: "run_9", spaceId: "spc_1", read: true, ...known });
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
    for (const status of terminalRunStatusValues) {
      const run = follow({ status, goes: false });
      await until(() => run.read().reading.status === "ready");
      expect(run.read().ended).toBe(true);
      expect(run.read().reading.complete).toBe(true);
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

  it("tells which question was asked, one it holds staying until then", async () => {
    const base = { turn_id: "trn_1", kind: "message", role: "assistant" } as const;
    const call = { type: "tool_call", id: "c1", name: "ask_user", arguments: {} } as const;
    const asks: PublicTranscriptEntry = { ...base, id: "1", parts: [{ ...call, question: true }] };
    const step = {
      ...{ id: "2", turn_id: "trn_1", kind: "step", type: "question_asked", level: "info" },
      data: { entry_id: "1", tool_call_id: "c1" },
    };
    const told = `event: entry\ndata: ${JSON.stringify(step)}\n\n`;
    for (const [last, states] of [
      [told, ["handed_over"]],
      ["", []],
    ] as const) {
      let end: () => void = () => {};
      globalThis.fetch = (async () => {
        await new Promise<void>((resolve) => (end = resolve));
        return new Response(`${last}event: end\ndata: {}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }) as unknown as typeof fetch;
      const run = follow({ status: "running", goes: true }, async () => ({
        data: [asks],
        hasMore: false,
      }));
      const drawn = () =>
        run.read().blocks.map((block) => (block.kind === "tool" ? block.state : block.kind));
      await until(() => run.read().reading.status === "ready");
      run.render({ status: "input_required", goes: false });
      expect(run.read().inFlight).toBe(false);
      expect(drawn()).toEqual(["running"]);
      end();
      await until(() => run.read().reading.complete);
      expect(drawn()).toEqual([...states]);
      run.unmount();
    }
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

describe("a run opened inside a transcript", () => {
  const message = (id: string, name: string): PublicTranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "tool_call", id, name, arguments: {} }],
  });
  const answer: PublicTranscriptEntry = {
    id: "2",
    turn_id: "trn_1",
    kind: "message",
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: "1",
        response: { id: "run_9", status: "success" },
        is_error: false,
      },
    ],
  };

  it("draws its own work, its activities led by their icon", async () => {
    const compaction = { kind: "step", type: "compaction", level: "info", data: {} } as const;
    const stored = [ENTRY, { id: "2", turn_id: "trn_1", ...compaction }, message("3", "search")];
    const host: NestedRunHost = {
      orgId: "org_1",
      spaceId: "spc_1",
      readPage: async () => ({ data: stored, hasMore: false }),
    };
    const launch = [message("1", "start_run"), answer];
    const [item] = transcriptItems(launch, [], { running: false }) as [ToolCallItem];
    const at = container();
    const root = createRoot(at);
    act(() =>
      root.render(
        <NestedRunHostContext value={host}>
          <NestedRunBlock
            item={item}
            call={runCallOf(item)!}
            open
            onOpenChange={() => {}}
            aroundRunning={false}
          />
        </NestedRunHostContext>,
      ),
    );
    await until(() => !!at.textContent?.includes("tool.actions.done"));
    expect(at.textContent).not.toContain("Bonjour");
    expect(at.textContent).not.toContain("transcript.step");
    const icons = elementsOf(at).map((node) => node.attributes.get("class") ?? "");
    expect(icons.some((name) => name.includes("lucide-sparkles"))).toBe(true);
    act(() => root.unmount());
  });
});
