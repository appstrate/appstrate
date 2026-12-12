// SPDX-License-Identifier: Apache-2.0

/**
 * Under « Tous les espaces » the address names no space, so a read names its own (spec §5.3): a
 * surface in no page space (a list, a shell widget) reads with no `X-Space-Id`, and a run's page
 * reads the run's logs, memory and agent in the run's OWN space, found by the organization's route.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router-dom";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { client } = await import("../../api/client.ts");
const { RunDetailPage } = await import("../run-detail.tsx");
const { useOrgScope } = await import("../../hooks/use-org-scope.ts");
const { useRun } = await import("../../hooks/use-runs.ts");
const { useAgents } = await import("../../hooks/use-packages.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { runKeys } = await import("../../lib/query-keys.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [
  testSpace("spc_a", ["runs:read", "agents:read", "persistence:read"], "Studio"),
  testSpace("spc_b", ["runs:read", "agents:read", "persistence:read"], "Coffre"),
];

let get: ReturnType<typeof spyOn> | undefined;
afterEach(() => get?.mockRestore());

describe("a read under « Tous les espaces » outside a page naming its space", () => {
  it("names no space: the acting space never stands in for one", () => {
    let header: Record<string, string | undefined> = {};
    function Probe() {
      header = useOrgScope().header;
      useRun("run_1");
      useAgents();
      return null;
    }
    const queryClient = memberSpaceClient(SPACES);
    // The tab's acting space is spc_a: a read must not take it.
    renderInSpace(<Probe />, {
      overview: true,
      readSpace: false,
      spaceId: "spc_a",
      queryClient,
      rest: "runs",
    });
    expect(header["X-Space-Id"]).toBeUndefined();
    const keys = queryClient
      .getQueryCache()
      .findAll()
      .map((query) => query.queryKey)
      .filter((key) => key[0] === "run" || key[0] === "agents");
    expect(keys).toEqual([
      ["run", "org_1", null, "run_1"],
      ["agents", "org_1", null],
    ]);
    // Neither is asked: a space read with no space is not sent.
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ["run"] })) {
      expect((query.options as { enabled?: unknown }).enabled).toBe(false);
    }
  });
});

describe("a run's page under « Tous les espaces »", () => {
  const ROUTE = "/o/:org/s/:space/agents/:scope/:name/runs/:runId";
  const ORG_RUN = [
    "get",
    "/api/orgs/{orgId}/runs/{id}",
    { params: { path: { orgId: "org_1", id: "run_1" } } },
  ];

  function renderRunPage(queryClient: QueryClient): string {
    return renderInSpace(
      <Routes>
        <Route path={ROUTE} element={<RunDetailPage />} />
      </Routes>,
      {
        overview: true,
        // The page names its read space itself, from the run; the acting space is spc_a.
        readSpace: false,
        spaceId: "spc_a",
        queryClient,
        rest: "agents/@acme/worker/runs/run_1",
      },
    );
  }

  it("waits for the organization to find the run before reading anything in a space", () => {
    const queryClient = memberSpaceClient(SPACES);
    renderRunPage(queryClient);
    expect(queryClient.getQueryCache().findAll({ queryKey: ["run"] })).toEqual([]);
    expect(queryClient.getQueryCache().findAll({ queryKey: ["run-logs"] })).toEqual([]);
    expect(queryClient.getQueryCache().findAll({ queryKey: ORG_RUN })).toHaveLength(1);
  });

  it("reads the run, its logs and its memory in the run's own space, named on each request", async () => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(ORG_RUN, { id: "run_1", spaceId: "spc_b" });
    renderRunPage(queryClient);

    const runQuery = queryClient
      .getQueryCache()
      .find({ queryKey: runKeys.detail("org_1", "spc_b", "run_1") });
    const logsQuery = queryClient
      .getQueryCache()
      .find({ queryKey: runKeys.logs("org_1", "spc_b", "run_1") });
    expect(runQuery).toBeDefined();
    expect(logsQuery).toBeDefined();
    // Nothing is keyed on the acting space.
    const inActing = queryClient
      .getQueryCache()
      .findAll()
      .filter((query) => query.queryKey.includes("spc_a"));
    expect(inActing).toEqual([]);

    get = spyOn(client, "GET").mockResolvedValue({
      data: { object: "list", data: [], hasMore: false },
    });
    const fetchOf = (query: { queryKey: readonly unknown[]; options: object }) =>
      queryClient.fetchQuery({ ...query.options, queryKey: query.queryKey });
    await fetchOf(logsQuery!);
    await fetchOf(runQuery!);
    const memory = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["agent-persistence"] })
      .filter((query) => query.queryKey.includes("spc_b"));
    expect(memory.length).toBeGreaterThan(0);
    await fetchOf(memory[0]!);

    const spaces = (get.mock.calls as [string, { headers?: Record<string, string> }][]).map(
      ([path, init]) => [path, init.headers?.["X-Space-Id"]],
    );
    expect(spaces).toEqual([
      ["/api/runs/{id}/logs", "spc_b"],
      ["/api/runs/{id}", "spc_b"],
      ["/api/agents/{scope}/{name}/persistence", "spc_b"],
    ]);
  });
});
