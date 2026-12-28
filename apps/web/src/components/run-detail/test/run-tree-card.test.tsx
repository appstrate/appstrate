// SPDX-License-Identifier: Apache-2.0

/** The runs a run's page shows: its tree on one timeline, and those launched through MCP, apart. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { RunsBelow } from "../../../hooks/use-run-tree.ts";
import { ApiError } from "../../../api/errors.ts";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { continuing, makeRun, makeSubRuns } from "../../../test/run-fixture.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { RunTreeCard } from "../run-tree-card.tsx";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });
await i18nReady;
await i18n.changeLanguage("fr");

const GRANTS = ["runs:read", "agents:read"];
const SPACES = [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)];
const MCP_TITLE = "Runs lancés par MCP";
const OTHER_TITLE = "Autres runs lancés par ce run";

const at = (seconds: number) => new Date(Date.UTC(2026, 6, 1, 10) + seconds * 1000).toISOString();
/** A run that took from `start` to `end`, in seconds. */
const run = (id: string, start: number, end: number, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id,
    spaceId: "spc_a",
    agent_name: id,
    package_ephemeral: false,
    status: "success",
    started_at: at(start),
    completed_at: at(end),
    duration: (end - start) * 1000,
    cost: 0.05,
    cost_pricing_status: "priced",
    ...over,
  });
const VEILLE = run("Veille", 0, 400, {
  runNumber: 42,
  cost: 0.09,
  sub_runs: makeSubRuns({ total: 3, failed: 1, cost: 0.22, cost_pricing_status: "priced" }),
});
const BELOW: RunsBelow = {
  rows: [
    { run: run("Recherche", 20, 120, { runNumber: 118 }), level: 1, above: ["Veille"] },
    {
      run: run("Extraction", 60, 100, { runNumber: 1, package_ephemeral: true }),
      level: 2,
      above: ["Veille", "Recherche"],
    },
    {
      run: run("Tarifs", 100, 200, { runNumber: 31, status: "timeout" }),
      level: 1,
      above: ["Veille"],
    },
  ],
  loading: 0,
};

const isEnabled = (query: { options: object }) =>
  (query.options as { enabled?: unknown }).enabled !== false;

function card({
  of = VEILLE,
  below = BELOW,
  mcpLaunches = [],
  queryClient = memberSpaceClient(SPACES),
}: {
  of?: EnrichedRun;
  below?: RunsBelow | null;
  mcpLaunches?: readonly string[] | null;
  queryClient?: QueryClient;
} = {}) {
  const html = renderInSpace(<RunTreeCard run={of} below={below} mcpLaunches={mcpLaunches} />, {
    queryClient,
    spanning: false,
    rest: "runs",
  });
  const text = (markup: string) =>
    markup
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const rows = (html.match(/<tr[\s\S]*?<\/tr>/g) ?? []).filter((row) => row.includes("<td"));
  const mcp = queryClient
    .getQueryCache()
    .getAll()
    .find((query) => query.queryKey[1] === "/api/orgs/{orgId}/runs")!;
  return { html, text: text(html), rows, lines: rows.map(text), mcp, queryClient };
}

/** The card once the list of runs launched through MCP answered. */
function withMcp(runs: EnrichedRun[], options: Parameters<typeof card>[0] = {}, total?: number) {
  const mcpLaunches = runs.map(({ id }) => id);
  const { mcp, queryClient } = card({ mcpLaunches, ...options });
  queryClient.setQueryData(mcp.queryKey, {
    object: "list",
    data: runs,
    total: total ?? runs.length,
    hasMore: false,
  });
  return card({ mcpLaunches, ...options, queryClient });
}

describe("the execution tree", () => {
  it("draws the run, then every run below it with its level, its status said in words", () => {
    const { lines, html } = card();
    expect(lines).toHaveLength(4);
    expect(lines[0]).toStartWith("Veille #42 succès");
    expect(lines[1]).toContain("Recherche #118 succès sous-run de niveau 1");
    // An inline run is alone of its agent: no number.
    expect(lines[2]).toContain("Extraction Inline succès sous-run de niveau 2");
    expect(lines[3]).toContain("Tarifs #31");
    expect(lines[3]).toContain("timeout");
    expect(html).toContain('style="--level:2"');
  });

  it("links every run but the one whose page it is", () => {
    const { rows } = card();
    expect(rows[0]).not.toContain("<a ");
    expect(rows[0]).toContain('aria-current="page"');
    expect(rows[1]).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/Recherche"');
  });

  it("leads from a run that is a message to its conversation, beside the row's own link", () => {
    const turn = continuing();
    const below = {
      ...BELOW,
      rows: BELOW.rows.map((row) => ({ ...row, run: { ...row.run, ...turn } })),
    };
    // The head of the page says it of its own run.
    const { rows, lines } = card({ of: { ...VEILLE, ...turn }, below });
    expect(lines[0]).not.toContain("Conversation");
    expect(lines[1]).toContain("Recherche #118 Conversation");
    const [own, conversation] = rows[1]!.match(/<a (?!aria-hidden|[^>]*aria-hidden).*?<\/a>/gs)!;
    expect(own).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/Recherche"');
    expect(conversation).toContain(
      'href="/o/acme/s/spc_a/runs/conversations/run_0?message=Recherche"',
    );
  });

  it("puts every run on one axis, red for one that failed or timed out", () => {
    const bars = card().rows.map((row) =>
      row.match(/data-timeline-bar[^>]*style="([^"]*)"[^>]*class="([^"]*)"/)!,
    );
    const place = bars.map(([, style]) => style!.match(/([\d.]+)%, 100%[^m]*max\(([\d.]+)%/)!);
    expect(place.map(([, left, width]) => [Number(left), Number(width)])).toEqual([
      [0, 100],
      [5, 25],
      [15, 10],
      [25, 25],
    ]);
    expect(bars.map(([, , classes]) => classes!.includes("bg-destructive"))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("says a run that finished without something it needed", () => {
    const metadata = { degraded_integrations: ["@acme/gmail"] };
    expect(card().text).not.toContain("dégradé");
    expect(card({ of: { ...VEILLE, metadata } }).lines[0]).toContain("dégradé");
  });

  it("draws no bar for a run that never started", () => {
    const waiting = run("Attente", 0, 0, { status: "pending", started_at: null, duration: null });
    const { rows, lines } = card({
      below: { rows: [{ run: waiting, level: 1, above: ["Veille"] }], loading: 0 },
    });
    expect(rows[0]).toContain("data-timeline-bar");
    expect(rows[1]).not.toContain("data-timeline-bar");
    expect(lines[1]).toContain("en attente");
  });

  it("says each run's own cost, and what they come to together in its head", () => {
    const { lines, text } = card();
    expect(lines[0]).toContain("0,09");
    expect(text).toStartWith("Arbre d’exécution 4 runs · 0,31");
    expect(text).not.toContain("à ce stade");
    const live = card({
      of: { ...VEILLE, status: "running", completed_at: null, duration: null },
    });
    expect(live.text).toMatch(/^Arbre d’exécution 4 runs · 0,31.*? à ce stade/);
  });

  it("holds rows while the tree is read, and does not count what it does not know", () => {
    const { rows, text } = card({ below: { rows: [], loading: 3 } });
    expect(rows).toHaveLength(4);
    expect(rows[3]).toContain("animate-pulse");
    expect(text).toContain("4 runs");
    const unknown = card({
      of: { ...VEILLE, sub_runs: null },
      below: { rows: [], loading: 1 },
    });
    expect(unknown.text).toStartWith("Arbre d’exécution Agent");
  });

  it("says a failed read under the run, with a way to ask again", () => {
    const failure = { error: new ApiError("internal", "x", 500), retry: () => {} };
    const { lines, rows } = card({ below: { rows: [], loading: 0, failure } });
    expect(lines[0]).toContain("Veille #42");
    expect(rows[1]).toContain('role="alert"');
    expect(lines[1]).toContain("Les sous-runs n’ont pas pu être chargés.");
    expect(lines[1]).toContain("Réessayer");
  });

  it("scrolls in a height of its own, however many runs there are", () => {
    expect(card().html).toMatch(/max-h-\[[^\]]*\] overflow-y-auto/);
  });

  it("is absent, and asks for nothing, when nothing is below and nothing went through MCP", () => {
    const { html, mcp } = card({ below: null });
    expect(html).toBe("");
    expect(isEnabled(mcp)).toBe(false);
  });
});

describe("the runs launched through MCP", () => {
  const relance = run("Relance", 500, 560, {
    runNumber: 9,
    cost: 1,
    spaceId: "spc_b",
    sub_runs: makeSubRuns({ total: 2, cost: 2, cost_pricing_status: "priced" }),
  });

  it("stand under their own heading, out of the count and the total", () => {
    const { html, text, lines } = withMcp([relance]);
    expect(html).toMatch(new RegExp(`<h3[^>]*>${MCP_TITLE}</h3>`));
    expect(text).toStartWith("Arbre d’exécution 4 runs · 0,31");
    expect(lines).toHaveLength(5);
    // A root of its own: its tree, its space, its cost with its sub-runs.
    expect(lines[4]).toMatch(/Relance #9 succès .*2 sous-runs .*Studio .*3,00/);
    expect(html).toContain('href="/o/acme/s/spc_b/agents/@acme/reporter/runs/Relance"');
  });

  it("are shown for a run with no sub-run, under its own line", () => {
    const { lines, text } = withMcp([relance], { of: { ...VEILLE, sub_runs: null }, below: null });
    expect(lines).toHaveLength(2);
    expect(text).toStartWith("Arbre d’exécution 1 run · 0,09");
  });

  it("are asked for only when the transcript records some, or cannot say", () => {
    expect(isEnabled(card({ mcpLaunches: [] }).mcp)).toBe(false);
    expect(isEnabled(card({ mcpLaunches: ["x", "y"] }).mcp)).toBe(true);
    const unsaid = card({ mcpLaunches: null });
    expect(isEnabled(unsaid.mcp)).toBe(true);
    expect(unsaid.html).not.toContain(MCP_TITLE);
    expect(withMcp([], { mcpLaunches: null, below: null }).html).toBe("");
    // Asked for while the transcript could not say, no longer waited for once it says there is none.
    unsaid.mcp.setState({ status: "pending", fetchStatus: "fetching" });
    expect(card({ below: null, queryClient: unsaid.queryClient }).html).toBe("");
  });

  it("are not said to be MCP's beside a sub-run of a tree that lost its root", () => {
    // Deleting the root nulls their `root_run_id`: the read cannot tell the two apart.
    const former = { of: { ...VEILLE, sub_runs: null }, below: null };
    const native = run("Tarifs", 20, 60);
    for (const { html, lines } of [
      withMcp([relance, native], { ...former, mcpLaunches: ["Relance"] }),
      withMcp([relance, native], { ...former, mcpLaunches: null }),
      withMcp([relance], { ...former, mcpLaunches: ["Relance"] }, 2),
    ]) {
      expect(html).not.toContain(MCP_TITLE);
      expect(html).toContain(OTHER_TITLE);
      expect(lines.length).toBeGreaterThan(1);
    }
    expect(withMcp([relance], former).html).toContain(MCP_TITLE);
  });

  it("say a failed read and the ones they leave out", () => {
    const { mcp, queryClient } = card({ mcpLaunches: ["x"], below: null });
    queryClient.setQueryDefaults(mcp.queryKey, { retryOnMount: false });
    mcp.setState({
      status: "error",
      fetchStatus: "idle",
      error: new ApiError("internal", "x", 500),
    });
    const failed = card({ mcpLaunches: ["x"], below: null, queryClient });
    expect(failed.text).toContain("Ces runs n’ont pas pu être chargés.");
    expect(failed.text).toContain("Réessayer");
    expect(withMcp([relance], {}, 140).text).toContain(
      "1 runs affichés sur 140, les plus récents.",
    );
  });
});
