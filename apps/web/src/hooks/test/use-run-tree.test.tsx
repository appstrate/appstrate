// SPDX-License-Identifier: Apache-2.0

/** The one read of a run tree: every page of the org route, in an entry a run event refreshes. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { broadRunKeys } = await import("../use-global-run-sync.ts");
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

  it("is stale after a run event of any space, as the lists are", async () => {
    const queryClient = new QueryClient();
    const { queryKey } = runTreeQuery("org_1", "run_root");
    queryClient.setQueryData(queryKey, []);
    for (const key of broadRunKeys("org_1", "spc_a")) {
      await queryClient.invalidateQueries({ queryKey: key });
    }
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });
});
