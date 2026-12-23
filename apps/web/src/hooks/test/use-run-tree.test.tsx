// SPDX-License-Identifier: Apache-2.0

/** The one read of a run tree: every page of the org route, in an entry its own runs' events refresh. */

import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { createBroadInvalidator, handleSSEMessage, trackStreamGaps } =
  await import("../use-global-run-sync.ts");
const { runTreeQuery, useRunTree, useRunTrees } = await import("../use-run-tree.ts");
const { makeRun } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace } = await import("../../test/space-context.ts");

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET");
});
afterEach(() => get.mockRestore());

type Asked = [string, { params: { path: unknown; query: Record<string, unknown> } }];

describe("a run tree's read", () => {
  it("follows the pages to the last, each after the last run of the one before", async () => {
    get
      .mockResolvedValueOnce({ data: { data: [{ id: "a" }, { id: "b" }], hasMore: true } })
      .mockResolvedValueOnce({ data: { data: [{ id: "c" }], hasMore: false } });
    const rows = await new QueryClient().fetchQuery(runTreeQuery("org_1", "run_root"));

    expect(rows.map((run) => run.id)).toEqual(["a", "b", "c"]);
    const asked = get.mock.calls as Asked[];
    expect(asked.map(([path]) => path)).toEqual(Array(2).fill("/api/orgs/{orgId}/runs"));
    expect(asked.map(([, init]) => init.params.query.startingAfter)).toEqual([undefined, "b"]);
    for (const [, init] of asked) {
      expect(init.params.path).toEqual({ orgId: "org_1" });
      expect(init.params.query).toMatchObject({ root_run_id: "run_root", limit: 100 });
      const fields = String(init.params.query.fields).split(",");
      expect(fields).toContain("sub_runs");
      expect(fields).toContain("origin_run_id");
      expect(fields).toContain("previous_response_id");
      expect(fields).toContain("previous_run");
      expect(fields).toContain("conversation_id");
      expect(fields).not.toContain("result");
      expect(fields).not.toContain("input");
    }
  });

  it("is one cache entry whether a screen asks for the tree or a list for several", () => {
    const queryClient = memberSpaceClient([]);
    queryClient.setQueryData(runTreeQuery("org_1", "run_root").queryKey, [makeRun({ id: "a" })]);
    function Probe() {
      const one = useRunTree("run_root").data;
      const [many] = useRunTrees(["run_root"]);
      const off = useRunTree("run_other", { enabled: false });
      return `${one?.[0]?.id} ${many?.data === one} ${off.fetchStatus}`;
    }
    expect(renderInSpace(<Probe />, { spanning: false, queryClient })).toBe("a true idle");
  });

  describe("shown while runs move", () => {
    const frame = (id: string, rootRunId: string | null) =>
      JSON.stringify({
        operation: "UPDATE",
        id,
        packageId: "@acme/agent",
        status: "running",
        userId: null,
        endUserId: null,
        orgId: "org_1",
        spaceId: "spc_b",
        scheduleId: null,
        rootRunId,
        previousResponseId: null,
        conversationId: null,
        error: null,
        modelError: null,
        startedAt: null,
        completedAt: null,
        duration: null,
      });

    /** Two trees and a conversation's list on screen; `reads` counts what each asked for. */
    async function shown() {
      jest.useFakeTimers();
      const queryClient = new QueryClient();
      const reads = { root: 0, other: 0, list: 0 };
      const show = (name: keyof typeof reads, queryKey: readonly unknown[]) =>
        new QueryObserver(queryClient, {
          queryKey,
          queryFn: () => ++reads[name],
          staleTime: Infinity,
        }).subscribe(() => {});
      show("root", runTreeQuery("org_1", "run_root").queryKey);
      show("other", runTreeQuery("org_1", "run_other").queryKey);
      show("list", ["get", "/api/orgs/{orgId}/runs", { params: {} }]);
      const settle = async (ms: number) => {
        jest.advanceTimersByTime(ms);
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      };
      await settle(1);
      const broad = createBroadInvalidator(() => queryClient);
      return {
        reads,
        queryClient,
        settle,
        send: (raw: string) => handleSSEMessage(queryClient, broad, "org_1", raw),
      };
    }
    afterEach(() => jest.useRealTimers());

    it("is not read again for another run's frames, which the lists follow", async () => {
      const { reads, send, settle } = await shown();
      for (let second = 0; second < 15; second += 1) {
        send(frame("run_new", null));
        await settle(1000);
      }
      expect(reads.root).toBe(1);
      expect(reads.other).toBe(1);
      expect(reads.list).toBeGreaterThan(5);
    });

    it("is read once per window for a burst of its own runs' frames, its root's included", async () => {
      const { reads, send, settle } = await shown();
      for (const id of ["run_a", "run_b", "run_c"]) send(frame(id, "run_root"));
      send(frame("run_root", null));
      await settle(1900);
      expect(reads.root).toBe(1);
      await settle(200);
      expect(reads).toMatchObject({ root: 2, other: 1 });
      send(frame("run_root", null));
      await settle(2100);
      expect(reads).toMatchObject({ root: 3, other: 1 });
      const { list } = reads;
      send(frame("run_a", "run_root"));
      await settle(2100);
      expect(reads).toEqual({ root: 4, other: 1, list: list + 1 });
    });

    it("is read again after a gap, whichever tree the lost frames were of", async () => {
      const { reads, queryClient, settle } = await shown();
      const stream = trackStreamGaps(() => queryClient, "org_1", "scope");
      stream.missed();
      stream.connected(20_000);
      await settle(1);
      expect(reads).toEqual({ root: 2, other: 2, list: 2 });
    });
  });
});
