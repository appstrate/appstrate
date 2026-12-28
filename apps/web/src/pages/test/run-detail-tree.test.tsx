// SPDX-License-Identifier: Apache-2.0

/** A run's page and its tree: when it is read, and what it changes of the run, its cost, its trail. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import { Route, Routes } from "react-router";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { RunDetailPage } = await import("../run-detail.tsx");
const { RunSnapshotInspector } =
  await import("../../components/run-detail/run-snapshot-inspector.tsx");
const { useRunInTree } = await import("../../hooks/use-run-in-tree.ts");
const { runTreeQuery } = await import("../../hooks/use-run-tree.ts");
const { runKeys } = await import("../../lib/query-keys.ts");
const { makeRun, makeSubRuns } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces("chat");

const SPACES = [testSpace("spc_a", ["runs:read", "agents:read"])];

const named = (id: string): RelatedRun => ({
  id,
  runNumber: 4,
  status: "success",
  spaceId: "spc_a",
  packageId: "@acme/reporter",
  agent_name: id,
  package_ephemeral: false,
});
const run = (id: string, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id,
    spaceId: "spc_a",
    agent_name: id,
    package_ephemeral: false,
    status: "success",
    origin_run_id: null,
    origin_run: null,
    root_run_id: null,
    sub_runs: null,
    cost: 0.1,
    cost_pricing_status: "priced",
    ...over,
  });
const sub = (id: string, parent: string, over: Partial<EnrichedRun> = {}) =>
  run(id, { root_run_id: "root", origin_run_id: parent, origin_run: named(parent), ...over });
/** The run that launched it was deleted. */
const ORPHAN = sub("b", "a", { origin_run_id: null, origin_run: null });

/** The page of `shown`, or its Overview; `tree` answers the read of its tree. */
function page(shown: EnrichedRun, tree?: EnrichedRun[] | "failed", element = <RunDetailPage />) {
  const queryClient: QueryClient = memberSpaceClient(SPACES);
  queryClient.setQueryData(runKeys.detail("org_1", "spc_a", shown.id), shown);
  const treeKey = runTreeQuery("org_1", shown.root_run_id ?? shown.id).queryKey;
  if (Array.isArray(tree)) queryClient.setQueryData(treeKey, tree);
  const draw = () =>
    renderInSpace(
      <Routes>
        <Route path="/o/:org/s/:space/agents/:scope/:name/runs/:runId" element={element} />
      </Routes>,
      { spanning: false, queryClient, rest: `agents/@acme/reporter/runs/${shown.id}` },
    );
  let html = draw();
  if (tree === "failed") {
    queryClient.setQueryDefaults(treeKey, { retryOnMount: false });
    queryClient
      .getQueryCache()
      .find({ queryKey: treeKey })!
      .setState({
        status: "error",
        fetchStatus: "idle",
        error: new ApiError("internal", "x", 500),
      });
    html = draw();
  }
  const queries = queryClient.getQueryCache().getAll();
  const asked = (match: (key: readonly unknown[]) => boolean) =>
    queries.some(
      (query) =>
        match(query.queryKey) && (query.options as { enabled?: unknown }).enabled !== false,
    );
  return {
    text: html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "),
    tree: asked(([scope]) => scope === "run-tree"),
    mcp: asked(([, path]) => path === "/api/orgs/{orgId}/runs"),
    parent: asked(
      ([, path, init]) =>
        path === "/api/orgs/{orgId}/runs/{id}" &&
        (init as { params: { path: { id: string } } }).params.path.id !== shown.id,
    ),
  };
}

describe("what a run's page asks for", () => {
  it("is nothing about a tree for a run with none, nor for a direct sub-run its row names", () => {
    for (const shown of [run("solo"), sub("a", "root")]) {
      const { tree, mcp, parent, text } = page(shown);
      expect({ tree, mcp, parent }).toEqual({ tree: false, mcp: false, parent: false });
      expect(text).not.toContain("Arbre d’exécution");
    }
  });

  it("is the tree for a run with sub-runs, one two levels down, and one whose parent was deleted", () => {
    expect(page(run("root", { sub_runs: makeSubRuns() })).tree).toBe(true);
    expect(page(sub("b", "a")).tree).toBe(true);
    expect(page(ORPHAN).tree).toBe(true);
  });
});

describe("the root of a sub-run whose parent was deleted", () => {
  it("is read when the tree does not name it, or cannot be read", () => {
    expect(page(ORPHAN, [ORPHAN]).parent).toBe(true);
    expect(page(ORPHAN, "failed").parent).toBe(true);
  });

  it("is not read while the tree may still name it, nor once it does", () => {
    expect(page(ORPHAN).parent).toBe(false);
    expect(page(ORPHAN, [sub("d", "e")]).parent).toBe(false);
    expect(page(ORPHAN, [ORPHAN, sub("d", "root")]).parent).toBe(false);
    expect(page(sub("b", "a"), [sub("a", "root"), sub("b", "a")]).parent).toBe(false);
  });
});

describe("the cost on a run's page", () => {
  /** The Overview of the page's panel, which a static render keeps closed. */
  const overview = (shown: EnrichedRun, tree?: EnrichedRun[] | "failed") => {
    function Overview() {
      const { run, below } = useRunInTree(shown, { subRuns: 0, mcpRuns: [] });
      return (
        <RunSnapshotInspector
          run={run}
          turns={[]}
          counts={{ messages: 0, steps: 0, warnings: 0, errors: 0, tools: 0 }}
          below={below}
          mcpLaunches={null}
          externalResults={[]}
          structuredOutput={null}
          memoryChangeCount={0}
          transcriptLoading={false}
          memoryLoading={false}
          modelFallback={null}
          errorReason={null}
          turnsDetail={{ open: false, onOpen: () => {}, onClose: () => {} }}
          onOpenTrace={() => {}}
          onOpenResults={() => {}}
          onOpenFile={() => {}}
        />
      );
    }

    return page(shown, tree, <Overview />);
  };
  const root = run("root", { sub_runs: makeSubRuns({ cost: 0.2, cost_pricing_status: "priced" }) });

  it("is the run's own alone when nothing is below it", () => {
    const { text } = overview(run("solo"));
    expect(text).toMatch(/Coût estimé de ce run 0,10/);
    expect(text).not.toContain("avec ses sous-runs");
  });

  it("is the total of the row until the tree answers, then of the tree", () => {
    expect(overview(root).text).toMatch(/Coût estimé avec ses sous-runs 0,30/);
    const answered = overview(root, [
      sub("a", "root", { cost: 0.5 }),
      sub("b", "a", { cost: 0.4 }),
    ]);
    expect(answered.text).toMatch(/Coût estimé de ce run 0,10/);
    expect(answered.text).toMatch(/Coût estimé avec ses sous-runs 1,00/);
    expect(answered.text).toMatch(/Arbre d’exécution 3 runs · 1,00/);
  });

  it("stands with the rest of the page when the tree cannot be read", () => {
    const { text } = overview(root, "failed");
    expect(text).toMatch(/Coût estimé avec ses sous-runs 0,30/);
    expect(text).toContain("Les sous-runs n’ont pas pu être chargés.");
    expect(text).toContain("Réessayer");
  });
});

describe("useRunInTree", () => {
  function inTree(
    shown: EnrichedRun,
    tree?: EnrichedRun[],
    launches: Parameters<typeof useRunInTree>[1] = { subRuns: 0, mcpRuns: [] },
    /** The rows were just read: nothing reads them again. */
    { fresh = false, root }: { fresh?: boolean; root?: EnrichedRun } = {},
  ) {
    const queryClient = memberSpaceClient(SPACES);
    if (root) {
      const init = { params: { path: { orgId: "org_1", id: root.id } } };
      queryClient.setQueryData(["get", "/api/orgs/{orgId}/runs/{id}", init], root);
    }
    if (fresh) queryClient.setDefaultOptions({ queries: { staleTime: Infinity } });
    const { queryKey } = runTreeQuery("org_1", shown.root_run_id ?? shown.id);
    if (tree) queryClient.setQueryData(queryKey, tree);
    let read: ReturnType<typeof useRunInTree>;
    function Probe() {
      read = useRunInTree(shown, launches);
      return null;
    }
    renderInSpace(<Probe />, { spanning: false, queryClient });
    return read!;
  }

  it("goes by the transcript for a run in flight, whose row does not follow its launches", () => {
    const live = run("root", { status: "running" });
    expect(inTree(live).below).toBeNull();
    expect(inTree(live, undefined, { subRuns: 0, mcpRuns: ["x", "y"] }).below).toBeNull();
    expect(inTree(live, undefined, { subRuns: 2, mcpRuns: [] }).below).toMatchObject({
      loading: 1,
    });
    const read = inTree(live, [sub("a", "root", { status: "running", cost: null })]);
    expect(read.run.sub_runs).toMatchObject({ total: 1, active: 1, cost: null });
  });

  it("shows a sub-run what is below it alone, and names what is above", () => {
    const tree = [sub("a", "root"), sub("b", "a"), sub("c", "b"), sub("d", "root")];
    const read = inTree(tree[1]!, tree);
    expect(read.below?.rows.map((row) => [row.run.id, row.level])).toEqual([["c", 1]]);
    expect(read.run.sub_runs?.total).toBe(1);
    expect(read.ancestors.map(({ id }) => id)).toEqual(["root", "a"]);
    expect(inTree(tree[2]!, tree).below).toBeNull();
  });

  it("names the root by its own read above a chain cut under it", () => {
    const above = (shown: EnrichedRun) =>
      inTree(shown, [ORPHAN, sub("c", "b")], undefined, { root: run("root") }).ancestors.map(
        ({ id }) => id,
      );
    expect(above(ORPHAN)).toEqual(["root"]);
    expect(above(sub("c", "b"))).toEqual(["root", "b"]);
  });

  it("goes by its own row for a sub-run launched since the tree was read", () => {
    const older = [sub("a", "root", { cost: 3 }), sub("b", "a", { cost: 4 })];
    const leaf = inTree(sub("new", "root"), older);
    expect(leaf.below).toBeNull();
    expect(leaf.run.sub_runs).toBeNull();

    const parent = sub("new", "root", { sub_runs: makeSubRuns({ total: 2 }) });
    const read = inTree(parent, older);
    expect(read.below).toMatchObject({ rows: [], loading: 2 });
    expect(read.run.sub_runs).toEqual(makeSubRuns({ total: 2 }));
    // No read going: nothing to wait for either.
    const settled = inTree(parent, older, undefined, { fresh: true });
    expect(settled.below).toBeNull();
    expect(settled.run.sub_runs?.total).toBe(2);
  });
});
