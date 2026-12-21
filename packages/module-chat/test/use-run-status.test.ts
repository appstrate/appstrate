// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import { ChatTransportProvider, type ChatTransport } from "../src/ui/runtime-context.ts";
import { useRunStatus, type RunReadAccess } from "../src/ui/use-run-status.ts";
import { container, installDomShim } from "./dom-shim.ts";

installDomShim();

const RUN = "run_1";
const ALL: RunReadAccess = { runs: true, files: true };

const fileRow = (id: string, runId = RUN) => ({
  id,
  name: `${id}.md`,
  mime: "text/markdown",
  size: 3,
  purpose: "agent_output",
  runId,
});

/**
 * A transport answering by path. Without `scoped`, its headers carry no org, so no SSE URL can be
 * built: the hook takes its no-tail path, where the one-shot run read is the last word on the run.
 * With it, the hook opens the run's live tail.
 */
function fakeTransport(routes: Record<string, () => unknown>, scoped = false) {
  const calls: string[] = [];
  const transport: ChatTransport = {
    getHeaders: () => (scoped ? { "X-Org-Id": "org_1", "X-Space-Id": "spc_1" } : {}),
    orgId: "org_1",
    spaceId: null,
    request: async (path) => {
      calls.push(path);
      const answer = routes[path];
      if (!answer) throw Object.assign(new Error("not found"), { status: 404 });
      return Response.json(answer());
    },
  };
  return { transport, calls };
}

/** Lets the hook's fetches and their state updates land. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function mount(
  transport: ChatTransport,
  initialStatus: string | undefined,
  access: RunReadAccess = ALL,
) {
  let last: ReturnType<typeof useRunStatus> | undefined;
  function Probe() {
    last = useRunStatus(RUN, initialStatus, undefined, undefined, access);
    return null;
  }
  const root = createRoot(container());
  act(() =>
    root.render(createElement(ChatTransportProvider, { value: transport }, createElement(Probe))),
  );
  return {
    read: () => last!,
    unmount: () => act(() => root.unmount()),
  };
}

describe("useRunStatus", () => {
  it("lists what a finished run produced, from the authoritative read", async () => {
    const { transport } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success", packageId: "@acme/agent" }),
      [runProducedFilesPath(RUN)]: () => ({
        object: "list",
        // A file chained in from an earlier run is listed by the route but is not this run's.
        data: [fileRow("file_out"), fileRow("file_in", "run_0")],
        hasMore: true,
      }),
    });
    const probe = mount(transport, "success");
    await settle();
    const state = probe.read();
    expect(state.status).toBe("success");
    expect(state.packageId).toBe("@acme/agent");
    expect(state.producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    expect(state.producedFilesTruncated).toBe(true);
    probe.unmount();
  });

  it("keeps an empty list when the file read fails", async () => {
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
    });
    const probe = mount(transport, "success");
    await settle();
    expect(calls).toContain(runProducedFilesPath(RUN));
    expect(probe.read().producedFiles).toEqual([]);
    expect(probe.read().producedFilesTruncated).toBe(false);
    probe.unmount();
  });

  it("reads no files for a reader without `files:read`", async () => {
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, "success", { runs: true, files: false });
    await settle();
    expect(calls).not.toContain(runProducedFilesPath(RUN));
    expect(probe.read().producedFiles).toEqual([]);
    probe.unmount();
  });

  it("re-reads the files of a run still in flight when asked", async () => {
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, undefined);
    await settle();
    // In flight: nothing reads the files until a publication asks for it.
    expect(calls).not.toContain(runProducedFilesPath(RUN));
    act(() => probe.read().refreshFiles());
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    probe.unmount();
  });

  /**
   * The live tail reads the stream through the global `fetch` (`followSseStream`'s default), so
   * these cases swap it for the stream they need and put it back.
   */
  async function withStream(answer: () => Response, body: () => Promise<void>) {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
    try {
      await body();
    } finally {
      globalThis.fetch = original;
    }
  }

  it("says how a run stored as under way ended from its read alone, the stream silent", async () => {
    const { transport } = fakeTransport(
      { [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }) },
      true,
    );
    const silent = () =>
      new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
    await withStream(silent, async () => {
      const probe = mount(transport, "pending");
      await settle();
      expect(probe.read().status).toBe("success");
      probe.unmount();
    });
  });

  it("reads the files once the live tail reports the run over", async () => {
    const { transport, calls } = fakeTransport(
      {
        [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
        [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
      },
      true,
    );
    const frame = `event: run_update\ndata: ${JSON.stringify({ id: RUN, status: "success", duration: 42 })}\n\n`;
    await withStream(
      () => new Response(frame, { headers: { "Content-Type": "text/event-stream" } }),
      async () => {
        const probe = mount(transport, "running");
        await settle();
        await settle();
        const state = probe.read();
        expect(state.status).toBe("success");
        expect(state.duration).toBe(42);
        expect(calls).toContain(runProducedFilesPath(RUN));
        expect(state.producedFiles.map((f) => f.id)).toEqual(["file_out"]);
        probe.unmount();
      },
    );
  });

  it("reads the files directly when the live tail is refused for good", async () => {
    const { transport } = fakeTransport(
      {
        [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
        [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
      },
      true,
    );
    await withStream(
      () => new Response("forbidden", { status: 403 }),
      async () => {
        const probe = mount(transport, "running");
        await settle();
        await settle();
        // No `run_update` will ever come: the files the run has published so far still show.
        expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
        probe.unmount();
      },
    );
  });

  it("fetches nothing for a reader who may not read runs", async () => {
    const { transport, calls } = fakeTransport({});
    const probe = mount(transport, "success", { runs: false, files: true });
    await settle();
    expect(calls).toEqual([]);
    expect(probe.read().runDenied).toBe(true);
    probe.unmount();
  });
});
