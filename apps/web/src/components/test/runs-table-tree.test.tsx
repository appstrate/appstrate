// SPDX-License-Identifier: Apache-2.0

/** Roots unfolding their sub-runs in place, over the shared table. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun, SubRunsSummary } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { runTreeQuery, type TreeRun } from "../../hooks/use-run-tree.ts";
import { useUnfoldedRuns } from "../../hooks/use-unfolded-runs.ts";
import { runTreeKeys } from "../../lib/query-keys.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { makeRun } from "../../test/run-fixture.ts";
import { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } from "../../test/space-context.ts";
import { useRunColumns } from "../run-columns.tsx";
import { RunsTable } from "../runs-table.tsx";

installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");

const below = (total: number, over: Partial<SubRunsSummary> = {}): SubRunsSummary => ({
  total,
  active: 0,
  failed: 0,
  cost: null,
  cost_pricing_status: null,
  tool_call_count: null,
  ...over,
});
const child = (id: string, origin_run_id: string | null, over: Partial<EnrichedRun> = {}) =>
  makeRun({ id, origin_run_id, root_run_id: "root", agent_name: id, runNumber: 7, ...over });

const ROOT = makeRun({ id: "root", agent_name: "Veille", sub_runs: below(3, { failed: 1 }) });
const PLAIN = makeRun({ id: "plain", agent_name: "Tri", runNumber: 9, sub_runs: null });
const TREE = [
  child("Rapport", "root", { sub_runs: below(1), started_at: "2026-07-01T10:01:00.000Z" }),
  child("Fiche", "Rapport", { package_ephemeral: true, runNumber: 1 }),
  child("Recherche", "root", { status: "failed", started_at: "2026-07-01T10:02:00.000Z" }),
];

const agentName = (run: Pick<EnrichedRun, "agent_name">) => run.agent_name ?? "?";
const agentIdentity = () => ({ icon: null, color: null });

function Harness({
  runs,
  unfolded,
  oneAgent,
}: {
  runs: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
}) {
  const unfolding = useUnfoldedRuns(runs, { enabled: !!unfolded, initial: unfolded });
  const columns = useRunColumns({ agentName, agentIdentity, oneAgent, unfolding });
  return (
    <RunsTable
      runs={runs}
      columns={columns}
      agentName={agentName}
      unfolding={unfolding}
      empty={null}
    />
  );
}

function table({
  runs = [ROOT, PLAIN],
  unfolded,
  oneAgent,
  seed,
}: {
  runs?: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
  seed?: (queryClient: QueryClient) => void;
}) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]);
  seed?.(queryClient);
  const html = renderInSpace(<Harness runs={runs} unfolded={unfolded} oneAgent={oneAgent} />, {
    spanning: false,
    queryClient,
    rest: "runs",
  });
  const cell = (id: string, column: string) =>
    (html.match(/<tr[\s\S]*?<\/tr>/g) ?? [])
      .find((row) => row.includes(`/runs/${id}"`))
      ?.match(new RegExp(`<td[^>]*data-column="${column}"[^>]*>([\\s\\S]*?)</td>`))?.[1];
  return {
    html,
    cell,
    labels: [...html.matchAll(/<a aria-label="([^"]*)"/g)].map((match) => match[1]),
    buttons: [
      ...html.matchAll(/<button[^>]*aria-expanded="(true|false)"[^>]*aria-label="([^"]*)"/g),
    ].map(([, open, label]) => `${label}: ${open}`),
    reads: queryClient.getQueryCache().findAll({ queryKey: runTreeKeys.inOrg(TEST_ORG.id) }).length,
  };
}

const treeKey = runTreeQuery(TEST_ORG.id, "root").queryKey;
const loaded = (rows: TreeRun[]) => (queryClient: QueryClient) =>
  queryClient.setQueryData(treeKey, rows);

describe("a list of roots", () => {
  it("draws one line per root, its sub-runs folded and unread", () => {
    const { labels, buttons, reads } = table({ unfolded: [] });
    expect(labels).toEqual(["Run #42 (Veille), 3 sous-runs, 1 échec", "Run #9 (Tri)"]);
    expect(buttons).toEqual(["Sous-runs de Veille #42: false"]);
    expect(reads).toBe(0);
  });

  it("keeps the button outside the row's link", () => {
    const cell = table({ unfolded: [] }).cell("root", "run")!;
    expect(cell.indexOf("<button")).toBeLessThan(cell.indexOf("<a "));
    expect(cell.slice(cell.indexOf("<a "))).not.toContain("<button");
  });

  it("keeps no room for a button while no root has sub-runs", () => {
    const { html, buttons } = table({ runs: [PLAIN], unfolded: [] });
    expect(buttons).toEqual([]);
    expect(html).not.toContain("size-6");
  });
});

describe("an unfolded root", () => {
  it("shows its direct sub-runs in launch order, a middle run with its own button", () => {
    const { labels, buttons } = table({ unfolded: ["root"], seed: loaded(TREE) });
    expect(labels).toEqual([
      "Run #42 (Veille), 3 sous-runs, 1 échec",
      "Run #7 (Rapport), sous-run de niveau 1, 1 sous-run",
      "Run #7 (Recherche), sous-run de niveau 1",
      "Run #9 (Tri)",
    ]);
    expect(buttons).toEqual(["Sous-runs de Veille #42: true", "Sous-runs de Rapport #7: false"]);
  });

  it("unfolds a second level from the same read, an inline run by its name alone", () => {
    const { labels, reads } = table({ unfolded: ["root", "Rapport"], seed: loaded(TREE) });
    expect(labels[2]).toBe("Fiche, sous-run de niveau 2");
    expect(labels).toHaveLength(5);
    expect(reads).toBe(1);
  });

  it("hangs a sub-run whose parent was deleted from the root", () => {
    const rows = [child("Orpheline", null), child("Perdue", "gone")];
    const { labels } = table({ unfolded: ["root"], seed: loaded(rows) });
    expect(labels.slice(1, 3)).toEqual([
      "Run #7 (Orpheline), sous-run de niveau 1",
      "Run #7 (Perdue), sous-run de niveau 1",
    ]);
  });

  it("leaves a sub-run's trigger empty, and names its agent inside one agent", () => {
    const { cell } = table({ unfolded: ["root"], oneAgent: true, seed: loaded(TREE) });
    expect(cell("Recherche", "trigger")!.replace(/<[^>]*>/g, "")).toBe("");
    expect(cell("root", "trigger")).toContain("Alice");
    expect(cell("Recherche", "run")).toContain(">Recherche<");
    expect(cell("root", "run")).not.toContain(">Veille<");
  });

  it("holds rows in the shape of the rows while it loads", () => {
    const { html, labels } = table({ unfolded: ["root"], oneAgent: true });
    expect(labels).toHaveLength(2);
    const held = html.match(/<tr[^>]*aria-hidden="true"[\s\S]*?<\/tr>/g)!;
    expect(held).toHaveLength(3);
    // A sub-run keeps its tile where the listed runs have none.
    expect(held[0]).toContain("size-8");
  });

  it("says a failed read under the root, with a retry", () => {
    const { html, labels } = table({
      unfolded: ["root"],
      seed: (queryClient) => {
        queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
        queryClient
          .getQueryCache()
          .build(queryClient, { queryKey: treeKey })
          .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle" });
      },
    });
    const failure = html.match(/role="alert"[\s\S]*?<\/tr>/)![0];
    expect(failure).toContain("Les sous-runs n’ont pas pu être chargés.");
    expect(failure).toContain("Réessayer");
    expect(labels).toHaveLength(2);
  });
});

describe("a flat list", () => {
  it("unfolds nothing and keeps the pill", () => {
    const { html, buttons, labels } = table({});
    expect(buttons).toEqual([]);
    expect(html).toContain("3 sous-runs, 1 échec</span>");
    expect(labels).toHaveLength(2);
  });

  it("reads rows that carry no sub-run field", () => {
    expect(table({ runs: [makeRun({ id: "old" })], unfolded: ["old"] }).labels).toHaveLength(1);
  });
});
