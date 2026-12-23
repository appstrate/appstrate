// SPDX-License-Identifier: Apache-2.0

/** What a thread's lines ask of the API: as many requests whatever the number of runs shown. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { runReadsOf } from "../src/ui/run-reads.ts";
import { ChatTransportProvider, type RunFollower } from "../src/ui/runtime-context.ts";
import { useRunStatus } from "../src/ui/use-run-status.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";

const container = installPlainDocument();
let unmount = () => {};
afterEach(() => {
  unmount();
  unmount = () => {};
});

const runIds = (count: number) => Array.from({ length: count }, (_, i) => `run_${i}`);
const url = (path: string) => new URL(path, "http://test.invalid");

/** The two lists over runs that each produced `filesEach` files, but the `unread` ones. */
function lists({
  filesEach = 1,
  unread = [],
  status = () => "success",
}: { filesEach?: number; unread?: string[]; status?: () => string } = {}) {
  return requestAnswering((path) => {
    const { pathname, searchParams } = url(path);
    const asked = (searchParams.get("id") ?? searchParams.get("runId") ?? "").split(",");
    const read = asked.filter((id) => !unread.includes(id));
    const rows = pathname.endsWith("/runs")
      ? read.map((id) => ({ id, status: status() }))
      : read.flatMap((runId) =>
          Array.from({ length: filesEach }, (_, i) => ({
            id: `file_${runId}_${i}`,
            name: `${i}.md`,
            purpose: "agent_output",
            runId,
          })),
        );
    const from = rows.findIndex((row) => row.id === searchParams.get("startingAfter")) + 1;
    const to = from + Number(searchParams.get("limit"));
    return Response.json({ data: rows.slice(from, to), hasMore: to < rows.length });
  });
}

const counted = (calls: { path: string }[]) => ({
  rows: calls.filter(({ path }) => url(path).pathname === "/api/orgs/org_1/runs").length,
  files: calls.filter(({ path }) => url(path).pathname === "/api/orgs/org_1/files").length,
  all: calls.length,
});

/** Shows a line per run of `ids`; returns the requests made and the host's stream. */
function show(ids: string[], request: ReturnType<typeof lists>) {
  const followers = new Set<RunFollower>();
  const transport = {
    ...transportOver(request),
    followRuns: (follower: RunFollower) => {
      followers.add(follower);
      return () => void followers.delete(follower);
    },
  };
  const produced = new Map<string, string[]>();
  function Line({ runId }: { runId: string }) {
    const { producedFiles } = useRunStatus(runId, "pending", undefined, {
      runs: true,
      files: true,
    });
    produced.set(
      runId,
      producedFiles.map(({ id }) => id),
    );
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container());
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          ChatTransportProvider,
          { value: transport },
          ids.map((runId) => createElement(Line, { key: runId, runId })),
        ),
      ),
    ),
  );
  unmount = () => act(() => root.unmount());
  const settle = async () => {
    for (let idle = 0; idle < 5;) {
      await act(() => Bun.sleep(1));
      idle = client.isFetching() ? 0 : idle + 1;
    }
  };
  const open = () => act(() => followers.forEach((follower) => follower.onOpen()));
  return { produced, settle, open };
}

describe("the reads of a thread's runs", () => {
  it("are one of the rows and one of the files, whatever the number of runs shown", async () => {
    for (const count of [1, 10, 60]) {
      const request = lists();
      const { produced, settle } = show(runIds(count), request);
      await settle();
      expect(counted(request.calls), `${count} runs`).toEqual({ rows: 1, files: 1, all: 2 });
      expect(produced.size).toBe(count);
      for (const [runId, files] of produced) expect(files).toEqual([`file_${runId}_0`]);
      unmount();
    }
  });

  it("are one again for every run still going when the stream opens", async () => {
    const request = lists({ status: () => "running" });
    const { settle, open } = show(runIds(30), request);
    await settle();
    expect(counted(request.calls)).toEqual({ rows: 1, files: 0, all: 1 });
    open();
    await settle();
    expect(counted(request.calls)).toEqual({ rows: 2, files: 0, all: 2 });
  });

  it("take as many ids as the filters do, then another request", async () => {
    const request = lists();
    const reads = runReadsOf(transportOver(request));
    const ids = runIds(101);
    const rows = await Promise.all(ids.map((id) => reads.row(id)));
    expect(rows.map((row) => row?.id)).toEqual(ids);
    expect(request.calls.map(({ path }) => url(path).searchParams.get("id")!.split(","))).toEqual([
      ids.slice(0, 100),
      ids.slice(100),
    ]);
  });

  it("go page after page for runs that produced more files than one holds", async () => {
    const request = lists({ filesEach: 70 });
    const reads = runReadsOf(transportOver(request));
    const files = await Promise.all(runIds(2).map((id) => reads.files(id)));
    expect(files.map(({ length }) => length)).toEqual([70, 70]);
    expect(counted(request.calls).files).toBe(2);
  });

  it("know nothing of a run the reader does not read, and fail none of the others", async () => {
    const reads = runReadsOf(transportOver(lists({ unread: ["run_1"] })));
    const rows = await Promise.all(runIds(3).map((id) => reads.row(id)));
    expect(rows.map((row) => row?.id)).toEqual(["run_0", undefined, "run_2"]);
  });

  it("leave for a later ask on their own: one already out is never joined", async () => {
    const statuses = ["running", "success"];
    const request = lists({ status: () => statuses[request.calls.length - 1]! });
    const reads = runReadsOf(transportOver(request));
    const early = reads.row("run_0");
    while (request.calls.length === 0) await Bun.sleep(1);
    const late = reads.row("run_0");
    expect((await early)?.status).toBe("running");
    expect((await late)?.status).toBe("success");
  });

  it("fail for each run asked for, and the next ones are read anew", async () => {
    let down = true;
    const up = lists();
    const reads = runReadsOf(
      transportOver((path, init) => (down ? Promise.reject(new Error("down")) : up(path, init))),
    );
    const failed = await Promise.allSettled(runIds(2).map((id) => reads.row(id)));
    expect(failed.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    down = false;
    expect((await reads.row("run_0"))?.id).toBe("run_0");
  });
});
