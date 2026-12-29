// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RunUpdate } from "../src/ui/run-events.ts";
import {
  ChatTransportProvider,
  type ChatTransport,
  type RunFollower,
} from "../src/ui/runtime-context.ts";
import {
  useRunFacts,
  useRunsBelow,
  useRunStatus,
  type RunReadAccess,
} from "../src/ui/use-run-status.ts";
import type { RunFacts } from "@appstrate/ui/transcript/nested-run-host";
import { installPlainDocument } from "../../ui/test/plain-document.ts";

const container = installPlainDocument();

const RUN = "run_1";
const FIELDS =
  "fields=id%2Cstatus%2CpackageId%2Cagent_name%2Cduration%2Ctool_call_count%2Csub_runs%2Cprevious_response_id%2Canswered&limit=100";
const rowsPath = (...ids: string[]) => `/api/orgs/org_1/runs?id=${ids.join("%2C")}&${FIELDS}`;
const filesPath = (...ids: string[]) =>
  `/api/orgs/org_1/files?runId=${ids.join("%2C")}&purpose=agent_output&limit=100`;
const ROW = rowsPath(RUN);
const FILES = filesPath(RUN);
const ALL: RunReadAccess = { runs: true, files: true };

const fileRow = (id: string, runId = RUN) => ({
  id,
  name: `${id}.md`,
  mime: "text/markdown",
  size: 3,
  purpose: "agent_output",
  runId,
});

const page = (data: unknown[], hasMore = false) => ({ object: "list", data, hasMore });

/** A transport answering by path, {@link ROW} by the row alone; `stream` plays the host's organization stream. */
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
      const body = await answer();
      return Response.json(path === ROW ? page([body]) : body);
    },
  };
  const stream = {
    followers,
    update: (update: RunUpdate) => act(() => followers.forEach((f) => f.onUpdate(update))),
    open: () => act(() => followers.forEach((f) => f.onOpen())),
  };
  return { transport, calls, stream };
}

/** Waits for the first request: a line's read leaves with those asked for beside it. */
async function out(calls: readonly string[]) {
  for (let turn = 0; turn < 100 && !calls.length; turn += 1) await act(() => Bun.sleep(1));
  expect(calls).toHaveLength(1);
}

let mounted: QueryClient;
/**
 * Lets the hook's reads and their state updates land: until none is under way for a few turns, as
 * one read may call for the next.
 */
async function settle() {
  for (let turn = 0, idle = 0; idle < 5; turn += 1) {
    if (turn > 1_000) throw new Error("a read never lands");
    await act(() => Bun.sleep(1));
    idle = mounted.isFetching() ? 0 : idle + 1;
  }
}

/** A run's line, the reply holding it and, `open`, the runs below it, over one cache. */
function mount(
  transport: ChatTransport,
  initialStatus: string | undefined,
  { access = ALL, open = false }: { access?: RunReadAccess; open?: boolean } = {},
) {
  let last: ReturnType<typeof useRunStatus> | undefined;
  let facts: RunFacts | undefined;
  let below: ReturnType<typeof useRunsBelow> | undefined;
  function Probe({ runId, open }: { runId: string; open: boolean }) {
    const call = { runId, launchFailed: false, ...(initialStatus && { status: initialStatus }) };
    facts = useRunFacts([call]).get(runId);
    last = useRunStatus(runId, initialStatus, undefined, access);
    below = useRunsBelow(runId, open && facts?.subRuns != null);
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = client;
  const root = createRoot(container());
  const render = (value: ChatTransport, runId: string, open: boolean) =>
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(ChatTransportProvider, { value }, createElement(Probe, { runId, open })),
        ),
      ),
    );
  render(transport, RUN, open);
  return {
    read: () => last!,
    facts: () => facts,
    below: (id: string) => below?.get(id),
    client,
    show: (value: ChatTransport, runId = RUN) => render(value, runId, open),
    unfold: () => render(transport, RUN, true),
    unmount: () => act(() => root.unmount()),
  };
}

describe("useRunStatus", () => {
  it("lists what a finished run produced, from the authoritative read", async () => {
    const { transport } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success", packageId: "@acme/agent" }),
      // A file chained in from an earlier run is listed by the route but is not this run's.
      [FILES]: () => page([fileRow("file_out"), fileRow("file_in", "run_0")]),
    });
    const probe = mount(transport, "success");
    await settle();
    const state = probe.read();
    expect(probe.facts()?.status).toBe("success");
    expect(state.packageId).toBe("@acme/agent");
    expect(state.producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    probe.unmount();
  });

  it("keeps an empty list when the file read fails", async () => {
    const { transport, calls } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success" }),
    });
    const probe = mount(transport, "success");
    await settle();
    expect(calls).toContain(FILES);
    expect(probe.read().producedFiles).toEqual([]);
    probe.unmount();
  });

  it("reads no files for a reader without `files:read`", async () => {
    const { transport, calls } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => page([fileRow("file_out")]),
    });
    const probe = mount(transport, "success", { access: { runs: true, files: false } });
    await settle();
    expect(calls).not.toContain(FILES);
    expect(probe.read().producedFiles).toEqual([]);
    probe.unmount();
  });

  it("re-reads the files of a run still in flight when asked", async () => {
    const { transport, calls } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running" }),
      [FILES]: () => page([fileRow("file_out")]),
    });
    const probe = mount(transport, undefined);
    await settle();
    // In flight: nothing reads the files until a publication asks for it.
    expect(calls).not.toContain(FILES);
    act(() => probe.read().refreshFiles());
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    probe.unmount();
  });

  it("says how a run stored as under way ended from its read alone, the stream silent", async () => {
    const { transport, calls } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => page([fileRow("file_out")]),
    });
    const probe = mount(transport, "pending");
    await settle();
    expect(probe.facts()?.status).toBe("success");
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    expect(calls).toHaveLength(2);
    probe.unmount();
  });

  it("follows its own run on the host's stream, then reads its files once and stops", async () => {
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running" }),
      [FILES]: () => page([fileRow("file_out")]),
    });
    const probe = mount(transport, "pending");
    await settle();
    stream.update({ id: "run_other", status: "failed" });
    expect(probe.facts()?.status).toBe("running");
    stream.update({ id: RUN, status: "success", duration: 42 });
    await settle();
    expect(probe.facts()).toMatchObject({ status: "success", duration: 42 });
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_out"]);
    expect(calls.filter((path) => path === FILES)).toHaveLength(1);
    expect(stream.followers.size).toBe(0);
    probe.unmount();
  });

  it("reads the run again when the stream opens, for the end it missed", async () => {
    let status = "running";
    const { transport, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status }),
    });
    const probe = mount(transport, "pending");
    await settle();
    status = "failed";
    stream.open();
    await settle();
    expect(probe.facts()?.status).toBe("failed");
    probe.unmount();
  });

  it("reads the run again when the stream opens under a read already out", async () => {
    const early = Promise.withResolvers<unknown>();
    const answers = [early.promise, { id: RUN, status: "failed" }];
    const { transport, calls, stream } = fakeTransport({ [ROW]: () => answers.shift() });
    const probe = mount(transport, "pending");
    await out(calls);
    stream.open();
    early.resolve({ id: RUN, status: "running" });
    await settle();
    expect(probe.facts()?.status).toBe("failed");
    probe.unmount();
  });

  it("shows nothing of the previous run under another run id", async () => {
    const { transport } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "failed", duration: 42 }),
      [FILES]: () => page([fileRow("file_out")]),
    });
    const probe = mount(transport, "pending");
    await settle();
    expect(probe.read().producedFiles).toHaveLength(1);
    probe.show(transport, "run_2");
    expect(probe.facts()).toBeUndefined();
    expect(probe.read().producedFiles).toEqual([]);
    probe.unmount();
  });

  it("reads the run again under a new authority, whose host drops what the last one read", async () => {
    const owner = fakeTransport({ [ROW]: () => ({ id: RUN, status: "success" }) });
    const persona = fakeTransport({});
    const probe = mount(owner.transport, undefined);
    await settle();
    expect(probe.facts()?.status).toBe("success");
    probe.client.removeQueries();
    probe.show(persona.transport);
    await settle();
    expect(persona.calls).toEqual([ROW]);
    expect(probe.facts()?.status).toBeUndefined();
    probe.unmount();
  });

  it("reads the files after the end, not by a read already out when the run ended", async () => {
    const early = Promise.withResolvers<unknown>();
    const answers = [early.promise, page([fileRow("file_1"), fileRow("late")])];
    const { transport, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running" }),
      [FILES]: () => answers.shift(),
    });
    const probe = mount(transport, "pending");
    await settle();
    act(() => probe.read().refreshFiles());
    stream.update({ id: RUN, status: "success" });
    await settle();
    early.resolve(page([fileRow("file_1")]));
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_1", "late"]);
    probe.unmount();
  });

  it("shows the files as last read: a deleted one goes", async () => {
    const answers = [page([fileRow("file_1"), fileRow("gone")]), page([fileRow("file_1")])];
    const { transport } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => answers.shift(),
    });
    const probe = mount(transport, "success");
    await settle();
    expect(probe.read().producedFiles).toHaveLength(2);
    act(() => probe.read().refreshFiles());
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["file_1"]);
    probe.unmount();
  });

  it("reads the files again when the network comes back after a failed read", async () => {
    let down = true;
    const { transport, calls } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => {
        if (down) throw new Error("unreachable");
        return page([fileRow("file_out")]);
      },
    });
    const probe = mount(transport, "success");
    const reads = () => calls.filter((path) => path === FILES).length;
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
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => page([fileRow("file_out")]),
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
      [ROW]: () => ({ id: RUN, status: "success" }),
      [FILES]: () => page([fileRow(id)]),
    });
    const probe = mount(fakeTransport(routes("owner")).transport, "success");
    await settle();
    probe.client.removeQueries();
    probe.show(fakeTransport(routes("persona")).transport);
    await settle();
    expect(probe.read().producedFiles.map((f) => f.id)).toEqual(["persona"]);
    probe.unmount();
  });

  it("never goes back: a read that left before the end does not undo it", async () => {
    const read = Promise.withResolvers<unknown>();
    const { transport, calls, stream } = fakeTransport({ [ROW]: () => read.promise });
    const probe = mount(transport, "pending");
    await out(calls);
    stream.update({ id: RUN, status: "success" });
    read.resolve({ id: RUN, status: "running" });
    await settle();
    expect(probe.facts()?.status).toBe("success");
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
    const probe = mount(transport, "success", { access: { runs: false, files: true } });
    await settle();
    expect(calls).toEqual([]);
    expect(probe.read().runDenied).toBe(true);
    probe.unmount();
  });
});

describe("what a run's line says of it, kept up to date", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const reads = (calls: string[], path = ROW) => calls.filter((call) => call === path).length;
  /** Runs `ms` of the clock, letting what lands on the way land. */
  const wait = async (ms: number) => {
    for (const step of [ms, 1, 1, 1]) {
      await act(async () => {
        jest.advanceTimersByTime(step);
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      });
    }
  };
  it("reads the row again once the run ended: the frame does not carry its counts", async () => {
    let row: object = {
      id: RUN,
      status: "running",
      agent_name: "Digest",
      tool_call_count: 2,
      sub_runs: null,
    };
    const { transport, calls, stream } = fakeTransport({ [ROW]: () => row });
    const line = mount(transport, "pending");
    await wait(1);
    expect(reads(calls)).toBe(1);
    expect(line.facts()).toMatchObject({ status: "running", name: "Digest", toolCalls: 2 });
    row = { id: RUN, status: "success", duration: 72_000, tool_call_count: 14, sub_runs: null };
    stream.update({ id: RUN, status: "success", duration: 72_000 });
    await wait(1);
    expect(reads(calls)).toBe(2);
    expect(line.facts()).toEqual({
      status: "success",
      // A frame carries no name: what the read said stays.
      name: "Digest",
      duration: 72_000,
      toolCalls: 14,
      subRuns: null,
      answered: false,
    });
    expect(stream.followers.size).toBe(0);
    line.unmount();
  });

  it("reads the row once for a burst of its sub-runs' frames, never for another tree's", async () => {
    let total = 0;
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({
        id: RUN,
        status: "running",
        sub_runs: total ? { total, active: total, failed: 0 } : null,
      }),
    });
    const line = mount(transport, "pending");
    await wait(1);
    stream.update({ id: "run_x", status: "running", rootRunId: "run_other" });
    stream.update({ id: "run_y", status: "running", rootRunId: null });
    await wait(2500);
    expect(reads(calls)).toBe(1);
    total = 3;
    for (const id of ["run_a", "run_b", "run_c"]) {
      stream.update({ id, status: "pending", rootRunId: RUN });
      await wait(100);
    }
    expect(reads(calls)).toBe(1);
    await wait(2000);
    expect(reads(calls)).toBe(2);
    expect(line.facts()?.subRuns).toMatchObject({ total: 3, failed: 0 });
    line.unmount();
  });

  it("follows a run that ended until those below it are over too", async () => {
    let sub = { total: 1, active: 1, failed: 0 };
    const { transport, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "success", sub_runs: sub }),
    });
    const line = mount(transport, "pending");
    await wait(1);
    expect(stream.followers.size).toBeGreaterThan(0);
    sub = { total: 1, active: 0, failed: 1 };
    stream.update({ id: "run_a", status: "failed", rootRunId: RUN });
    await wait(2100);
    expect(line.facts()?.subRuns).toMatchObject({ total: 1, failed: 1 });
    expect(stream.followers.size).toBe(0);
    line.unmount();
  });

  it("reads once for an opening that comes while frames are gathered", async () => {
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running" }),
    });
    const line = mount(transport, "pending");
    await wait(1);
    stream.update({ id: "run_a", status: "running", rootRunId: RUN });
    stream.open();
    await wait(2_100);
    expect(reads(calls)).toBe(2);
    line.unmount();
  });

  it("drops the count of its sub-runs once its row says none, never for a frame that says nothing", async () => {
    let sub: object | null = { total: 2, active: 2, failed: 0 };
    const { transport, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running", tool_call_count: 3, sub_runs: sub }),
    });
    const line = mount(transport, "pending");
    await wait(1);
    stream.update({ id: RUN, status: "running" });
    expect(line.facts()).toMatchObject({ toolCalls: 3, subRuns: { total: 2 } });
    sub = null;
    stream.open();
    await wait(1);
    expect(line.facts()).toMatchObject({ toolCalls: 3, subRuns: null });
    line.unmount();
  });

  const TREE = `/api/orgs/org_1/runs?root_run_id=${RUN}&${FIELDS}`;

  it("reads the runs below an open run in one read of its tree, page after page, refreshed with it", async () => {
    const next = `${TREE}&startingAfter=run_a`;
    let status = "running";
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running", sub_runs: { total: 2, active: 1, failed: 0 } }),
      [TREE]: () => ({
        data: [{ id: "run_a", status, agent_name: "Web search", tool_call_count: 4 }],
        hasMore: true,
      }),
      [next]: () => ({ data: [{ id: "run_b", status: "success", duration: 9 }], hasMore: false }),
    });
    const { below, unfold, unmount } = mount(transport, "pending");
    await wait(1);
    // Folded: nothing beyond its own row.
    expect(calls).toEqual([ROW]);
    unfold();
    await wait(1);
    expect(calls).toEqual([ROW, TREE, next]);
    expect(below("run_a")).toMatchObject({
      status: "running",
      name: "Web search",
      toolCalls: 4,
    });
    expect(below("run_b")).toMatchObject({ status: "success", duration: 9 });
    status = "failed";
    stream.update({ id: "run_a", status: "failed", rootRunId: RUN });
    stream.update({ id: "run_a", status: "failed", rootRunId: RUN });
    await wait(2100);
    expect(reads(calls, TREE)).toBe(2);
    expect(below("run_a")?.status).toBe("failed");
    unmount();
  });

  it("reads the tree again for a frame its first read, still out, left too early to say", async () => {
    const early = Promise.withResolvers<unknown>();
    const tree = (status: string) => ({ data: [{ id: "run_a", status }], hasMore: false });
    const answers = [early.promise, tree("failed")];
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running", sub_runs: { total: 1, active: 1, failed: 0 } }),
      [TREE]: () => answers.shift(),
    });
    const { below, unmount } = mount(transport, "pending", { open: true });
    await wait(1);
    expect(reads(calls, TREE)).toBe(1);
    stream.update({ id: "run_a", status: "failed", rootRunId: RUN });
    await wait(2_100);
    early.resolve(tree("running"));
    await wait(1);
    expect(below("run_a")?.status).toBe("failed");
    expect(reads(calls, TREE)).toBe(2);
    unmount();
  });

  it("reads the tree again for a frame after which its row says all is over", async () => {
    const row = (active: number) => ({
      id: RUN,
      status: "success",
      sub_runs: { total: 1, active, failed: 0 },
    });
    const late = Promise.withResolvers<unknown>();
    const answers = [row(1), late.promise, row(0)];
    let status = "running";
    const { transport, stream } = fakeTransport({
      [ROW]: () => answers.shift(),
      [TREE]: () => ({ data: [{ id: "run_a", status }], hasMore: false }),
    });
    const { below, unmount } = mount(transport, "pending", { open: true });
    await wait(1);
    // Both are read; the tree answers first, then the sub-run ends.
    stream.open();
    await wait(1);
    status = "success";
    stream.update({ id: "run_a", status: "success", rootRunId: RUN });
    late.resolve(row(0));
    await wait(1);
    expect(stream.followers.size).toBe(0);
    await wait(2_100);
    expect(below("run_a")?.status).toBe("success");
    unmount();
  });

  it("reads nothing for a line gone while frames were gathered", async () => {
    const { transport, calls, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, status: "running" }),
    });
    const line = mount(transport, "pending");
    await wait(1);
    stream.update({ id: "run_a", status: "running", rootRunId: RUN });
    line.unmount();
    await wait(2_100);
    expect(calls).toEqual([ROW]);
  });
});

describe("the row of a run that asked", () => {
  const NEXT = "run_2";

  /** The lines of `runIds` over one cache, each run's row read from `rows`. */
  async function lines(rows: Record<string, Record<string, unknown>>, ...runIds: string[]) {
    const { transport, stream } = fakeTransport({
      [ROW]: () => ({ id: RUN, ...rows[RUN] }),
      [rowsPath(NEXT)]: () => page([{ id: NEXT, ...rows[NEXT] }]),
    });
    let facts: ReadonlyMap<string, RunFacts> = new Map();
    const Line = ({ runId }: { runId: string }) => {
      useRunStatus(runId, undefined, undefined, { runs: true, files: false });
      return null;
    };
    const Reply = () => {
      facts = useRunFacts([{ runId: RUN, launchFailed: false }]);
      return null;
    };
    mounted = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const root = createRoot(container());
    const show = async (...shown: string[]) => {
      const drawn = shown.map((runId) => createElement(Line, { key: runId, runId }));
      act(() =>
        root.render(
          createElement(
            QueryClientProvider,
            { client: mounted },
            createElement(ChatTransportProvider, { value: transport }, createElement(Reply), drawn),
          ),
        ),
      );
      await settle();
    };
    await show(...runIds);
    return { facts: () => facts.get(RUN), show, stream, unmount: () => act(() => root.unmount()) };
  }

  it("says it was answered once the run that answered it is read", async () => {
    const asked: Record<string, unknown> = { status: "input_required", answered: false };
    const next = { status: "running", previous_response_id: RUN };
    const { facts, show, unmount } = await lines({ [RUN]: asked, [NEXT]: next }, RUN);
    expect(facts()).toMatchObject({ status: "input_required", answered: false });
    asked.answered = true;
    await show(RUN, NEXT);
    expect(facts()).toMatchObject({ status: "input_required", answered: true });
    unmount();
  });

  it("is followed until it is abandoned", async () => {
    const asked: Record<string, unknown> = { status: "input_required", answered: false };
    const { facts, stream, unmount } = await lines({ [RUN]: asked }, RUN);
    asked.status = "cancelled";
    stream.update({ id: RUN, status: "cancelled" });
    await settle();
    expect(facts()).toMatchObject({ status: "cancelled" });
    unmount();
  });
});
