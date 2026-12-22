// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import type { RunUpdate } from "../src/ui/run-events.ts";
import {
  ChatTransportProvider,
  type ChatTransport,
  type RunFollower,
} from "../src/ui/runtime-context.ts";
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

/** A transport answering by path; `stream` plays the host's organization stream. */
function fakeTransport(routes: Record<string, () => unknown>) {
  const calls: string[] = [];
  const followers = new Set<RunFollower>();
  const transport: ChatTransport = {
    getHeaders: () => ({}),
    orgId: "org_1",
    spaceId: null,
    followRuns: (follower) => {
      followers.add(follower);
      return () => void followers.delete(follower);
    },
    request: async (path) => {
      calls.push(path);
      const answer = routes[path];
      if (!answer) throw Object.assign(new Error("not found"), { status: 404 });
      return Response.json(await answer());
    },
  };
  const stream = {
    followers,
    update: (update: RunUpdate) => act(() => followers.forEach((f) => f.onUpdate(update))),
    open: () => act(() => followers.forEach((f) => f.onOpen())),
  };
  return { transport, calls, stream };
}

/** Lets the hook's fetches and their state updates land. */
const settle = () => act(() => Bun.sleep(25));

function mount(
  transport: ChatTransport,
  initialStatus: string | undefined,
  access: RunReadAccess = ALL,
) {
  let last: ReturnType<typeof useRunStatus> | undefined;
  function Probe({ runId, status }: { runId: string; status: string | undefined }) {
    last = useRunStatus(runId, status, undefined, undefined, access);
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container());
  const render = (value: ChatTransport, runId: string, status = initialStatus) =>
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(ChatTransportProvider, { value }, createElement(Probe, { runId, status })),
        ),
      ),
    );
  render(transport, RUN);
  return {
    read: () => last!,
    client,
    render,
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

  it("says how a run stored as under way ended from its read alone, the stream silent", async () => {
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, "pending");
    await settle();
    expect(probe.read().status).toBe("success");
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    expect(calls).toHaveLength(2);
    probe.unmount();
  });

  it("follows its own run on the host's stream, then reads its files once and stops", async () => {
    const { transport, calls, stream } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, "pending");
    await settle();
    stream.update({ id: "run_other", status: "failed" });
    expect(probe.read().status).toBe("running");
    stream.update({ id: RUN, status: "success", duration: 42 });
    await settle();
    expect(probe.read()).toMatchObject({ status: "success", duration: 42 });
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    expect(calls.filter((path) => path === runProducedFilesPath(RUN))).toHaveLength(1);
    expect(stream.followers.size).toBe(0);
    probe.unmount();
  });

  it("reads the run again when the stream opens, for the end it missed", async () => {
    let status = "running";
    const { transport, stream } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status }),
    });
    const probe = mount(transport, "pending");
    await settle();
    status = "failed";
    stream.open();
    await settle();
    expect(probe.read().status).toBe("failed");
    probe.unmount();
  });

  it("reads the run again when the stream opens under a read already out", async () => {
    const early = Promise.withResolvers<unknown>();
    const answers = [early.promise, { id: RUN, status: "failed", error: "boom" }];
    const { transport, stream } = fakeTransport({ [`/api/runs/${RUN}`]: () => answers.shift() });
    const probe = mount(transport, "pending");
    stream.open();
    early.resolve({ id: RUN, status: "running" });
    await settle();
    expect(probe.read()).toMatchObject({ status: "failed", error: "boom" });
    probe.unmount();
  });

  it("takes the end its launch result tells over a status held as under way", async () => {
    const { transport } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
    });
    const probe = mount(transport, "pending");
    await settle();
    probe.render(transport, RUN, "success");
    expect(probe.read().status).toBe("success");
    probe.unmount();
  });

  it("shows nothing of the previous run under another run id", async () => {
    const { transport } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "failed", error: "boom", duration: 42 }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, "pending");
    await settle();
    expect(probe.read().producedFiles).toHaveLength(1);
    probe.render(transport, "run_2");
    expect(probe.read()).toMatchObject({
      status: undefined,
      error: undefined,
      duration: undefined,
      producedFiles: [],
    });
    probe.unmount();
  });

  it("reads the run again under a new authority, whose host drops what the last one read", async () => {
    const owner = fakeTransport({ [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }) });
    const persona = fakeTransport({});
    const probe = mount(owner.transport, undefined);
    await settle();
    expect(probe.read().status).toBe("success");
    probe.client.removeQueries();
    probe.render(persona.transport, RUN);
    await settle();
    expect(persona.calls).toEqual([`/api/runs/${RUN}`]);
    expect(probe.read().status).toBeUndefined();
    probe.unmount();
  });

  it("reads the files after the end, not by a read already out when the run ended", async () => {
    const early = Promise.withResolvers<unknown>();
    const answers = [early.promise, { object: "list", data: [fileRow("file_1"), fileRow("late")] }];
    const { transport, stream } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "running" }),
      [runProducedFilesPath(RUN)]: () => answers.shift(),
    });
    const probe = mount(transport, "pending");
    await settle();
    act(() => probe.read().refreshFiles());
    stream.update({ id: RUN, status: "success" });
    await settle();
    early.resolve({ object: "list", data: [fileRow("file_1")] });
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_1", "late"]);
    probe.unmount();
  });

  it("shows the last page as read: a deleted file goes, and so does the cut", async () => {
    const answers = [
      { object: "list", data: [fileRow("file_1"), fileRow("gone")], hasMore: true },
      { object: "list", data: [fileRow("file_1")], hasMore: false },
    ];
    const { transport } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => answers.shift(),
    });
    const probe = mount(transport, "success");
    await settle();
    expect(probe.read().producedFilesTruncated).toBe(true);
    act(() => probe.read().refreshFiles());
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_1"]);
    expect(probe.read().producedFilesTruncated).toBe(false);
    probe.unmount();
  });

  it("reads the files again when the network comes back after a failed read", async () => {
    let down = true;
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => {
        if (down) throw new Error("unreachable");
        return { object: "list", data: [fileRow("file_out")] };
      },
    });
    const probe = mount(transport, "success");
    const reads = () => calls.filter((path) => path === runProducedFilesPath(RUN)).length;
    try {
      await settle();
      expect(reads()).toBe(1);
      down = false;
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await settle();
      expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
      expect(reads()).toBe(2);
    } finally {
      onlineManager.setOnline(true);
      probe.unmount();
    }
  });

  it("reads a finished run no more when the network comes back", async () => {
    const { transport, calls } = fakeTransport({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow("file_out")] }),
    });
    const probe = mount(transport, "success");
    await settle();
    expect(calls).toHaveLength(2);
    try {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await settle();
      expect(calls).toHaveLength(2);
    } finally {
      onlineManager.setOnline(true);
      probe.unmount();
    }
  });

  it("reads a finished run and its files again under a new authority", async () => {
    const routes = (id: string) => ({
      [`/api/runs/${RUN}`]: () => ({ id: RUN, status: "success" }),
      [runProducedFilesPath(RUN)]: () => ({ object: "list", data: [fileRow(id)] }),
    });
    const probe = mount(fakeTransport(routes("owner")).transport, "success");
    await settle();
    probe.client.removeQueries();
    probe.render(fakeTransport(routes("persona")).transport, RUN);
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["persona"]);
    probe.unmount();
  });

  it("never goes back: a read that left before the end does not undo it", async () => {
    const read = Promise.withResolvers<unknown>();
    const { transport, stream } = fakeTransport({ [`/api/runs/${RUN}`]: () => read.promise });
    const probe = mount(transport, "pending");
    stream.update({ id: RUN, status: "success" });
    read.resolve({ id: RUN, status: "running" });
    await settle();
    expect(probe.read().status).toBe("success");
    probe.unmount();
  });

  it("follows nothing for a run already over, and lets go of the stream on unmount", async () => {
    const { transport, stream } = fakeTransport({});
    const over = mount(transport, "success");
    expect(stream.followers.size).toBe(0);
    over.unmount();
    const going = mount(transport, "running");
    expect(stream.followers.size).toBe(1);
    going.unmount();
    expect(stream.followers.size).toBe(0);
    await settle();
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
