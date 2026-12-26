// SPDX-License-Identifier: Apache-2.0

/** A run's page and the runs around it: their lines in its Journal, and the way back to its parent. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { useJournalNarrowing } = await import("../../../hooks/use-journal-narrowing.ts");
const { RunExecutionView } = await import("../run-execution-view.tsx");
const { RunOriginLink, RunParentLink } = await import("../run-parent-link.tsx");
const { useLaunchedRunFacts } = await import("../../../hooks/use-run-in-tree.ts");
const { runTreeQuery } = await import("../../../hooks/use-run-tree.ts");
const { ACROSS_SPACES, agentsKeys, runKeys } = await import("../../../lib/query-keys.ts");
const { makeRun, makeSubRuns } = await import("../../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "agents"]);

const GRANTS = ["runs:read", "agents:read"];
const SPACES = [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)];

const published = (over: Partial<EnrichedRun> = {}) =>
  makeRun({ spaceId: "spc_a", package_ephemeral: false, origin_run_id: null, ...over });
const child = (over: Partial<EnrichedRun> = {}) =>
  published({ id: "run_c", runNumber: 7, agent_name: "reporter", ...over });

const parent = published({ id: "run_p", runNumber: 3, agent_name: "reporter" });

const inAtelier = (node: React.ReactElement, queryClient: QueryClient) =>
  renderInSpace(node, { queryClient, spanning: false, rest: "runs" });

const queryOf = (queryClient: QueryClient, path: string) =>
  queryClient
    .getQueryCache()
    .getAll()
    .find((query) => query.queryKey[1] === path)!;
/** The runs launched through MCP, by id; the page asks the same route for its exchange. */
const listOf = (queryClient: QueryClient) =>
  queryClient
    .getQueryCache()
    .getAll()
    .find(
      ({ queryKey }) =>
        queryKey[1] === "/api/orgs/{orgId}/runs" &&
        !JSON.stringify(queryKey[2]).includes('"conversation_id":'),
    )!;
const isEnabled = (query: { options: object }) =>
  (query.options as { enabled?: unknown }).enabled !== false;

function fail(queryClient: QueryClient, query: { queryKey: readonly unknown[] }) {
  queryClient.setQueryDefaults(query.queryKey, { retryOnMount: false });
  queryClient
    .getQueryCache()
    .find({ queryKey: query.queryKey })!
    .setState({ status: "error", fetchStatus: "idle", error: new ApiError("internal", "x", 500) });
}

describe("a child's line in the Journal", () => {
  const base = { turn_id: "trn_1" };
  /** `run_p` launched `run_c` without waiting, cancelled it, and was told so by `cancel_run` alone. */
  const cancelled: PublicTranscriptEntry[] = [
    {
      ...base,
      id: "1",
      kind: "message",
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "c1",
          name: "appstrate_platform__start_run",
          arguments: { scope: "@acme", name: "reporter", wait: false },
        },
      ],
    },
    {
      ...base,
      id: "2",
      kind: "step",
      type: "run_launched",
      level: "info",
      data: { tool_call_id: "c1", runId: "run_c", spaceId: "spc_a", packageId: "@acme/reporter" },
    },
    {
      ...base,
      id: "3",
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: "c1",
          is_error: false,
          response: { id: "run_c", status: "pending" },
        },
      ],
    },
  ];
  const journal = (
    queryClient: QueryClient,
    entries: PublicTranscriptEntry[] = cancelled,
    over: Partial<EnrichedRun> = { sub_runs: makeSubRuns() },
  ) => {
    const Journal = () => (
      <RunExecutionView
        run={published({ id: "run_p", status: "success", ...over })}
        transcript={
          {
            entries,
            live: [],
            lastId: "3",
            settled: [],
            status: "ready",
          } as unknown as TranscriptReading
        }
        agentName="reporter"
        // What the thread draws is read as it comes on screen; these lines are drawn at once.
        narrowing={useJournalNarrowing("run_p", "tools")}
      />
    );
    return inAtelier(<Journal />, queryClient)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
  };
  const treeKey = runTreeQuery("org_1", "run_p").queryKey;
  const reads = (queryClient: QueryClient) => ({
    tree: isEnabled(queryClient.getQueryCache().find({ queryKey: treeKey })!),
    mcp: isEnabled(listOf(queryClient)),
  });
  /** `launched` through the MCP server's own tool instead of the platform's. */
  const throughMcp = cancelled.map((entry) =>
    entry.kind === "message" && entry.role === "assistant"
      ? {
          ...entry,
          parts: entry.parts.map((part) =>
            part.type === "tool_call" ? { ...part, name: "appstrate__start_run" } : part,
          ),
        }
      : entry,
  ) as PublicTranscriptEntry[];

  it("says how the child ended off the page's own tree, no other read", () => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(treeKey, [child({ status: "cancelled", root_run_id: "run_p" })]);
    expect(journal(queryClient)).toContain("annulé");
    expect(reads(queryClient)).toEqual({ tree: true, mcp: false });
  });

  it("names the child, and says how long it took, its tools and its sub-runs", () => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(treeKey, [
      child({
        root_run_id: "run_p",
        agent_name: "Rapport trimestriel",
        status: "success",
        duration: 72_000,
        tool_call_count: 14,
        sub_runs: makeSubRuns({ total: 3, failed: 1 }),
      }),
    ]);
    const text = journal(queryClient);
    expect(text).toContain("Rapport trimestriel");
    expect(text).toContain("terminé · 1 min 12 s · 14 outils · 3 sous-runs (1 échec)");
  });

  it("knows the runs of every level of the tree, for one opened inside another", () => {
    const queryClient = memberSpaceClient(SPACES);
    const deep = { root_run_id: "run_p", status: "success", duration: 72_000 } as const;
    queryClient.setQueryData(treeKey, [
      child({ ...deep, id: "run_c", origin_run_id: "run_p" }),
      child({
        ...deep,
        id: "run_d",
        origin_run_id: "run_c",
        agent_name: "Fiche",
        error: QUESTION_ABANDONED,
      }),
    ]);
    const facts: unknown[] = [];
    function Probe() {
      const run = published({ id: "run_p", sub_runs: makeSubRuns({ total: 2 }) });
      for (const [id, { name, error }] of useLaunchedRunFacts(run, cancelled)) {
        facts.push([id, name, error]);
      }
      return null;
    }
    inAtelier(<Probe />, queryClient);
    expect(facts).toEqual([
      ["run_c", "reporter", null],
      ["run_d", "Fiche", QUESTION_ABANDONED],
    ]);
  });

  it("asks for the runs launched through MCP, which no tree holds, and for no tree", () => {
    const queryClient = memberSpaceClient(SPACES);
    journal(queryClient, throughMcp, { sub_runs: null });
    expect(reads(queryClient)).toEqual({ tree: false, mcp: true });
    queryClient.setQueryData(listOf(queryClient).queryKey, {
      object: "list",
      data: [child({ agent_name: "Relance", status: "success", duration: 72_000 })],
      total: 1,
      hasMore: false,
    });
    const text = journal(queryClient, throughMcp, { sub_runs: null });
    expect(text).toContain("Relance");
    expect(text).toContain("terminé · 1 min 12 s");
  });

  it("asks for nothing when the run launched none", () => {
    const queryClient = memberSpaceClient(SPACES);
    journal(queryClient, [], { sub_runs: null });
    expect(reads(queryClient)).toEqual({ tree: false, mcp: false });
  });
});

describe("RunOriginLink", () => {
  const PARENT_PATH = "/api/orgs/{orgId}/runs/{id}";
  // No `root_run_id`: launched through the MCP server, and listed by the parent's card all the same.
  const launched = child({ origin_run_id: "run_p", root_run_id: null });
  const link = (queryClient: QueryClient, run = launched) =>
    inAtelier(<RunOriginLink run={run} />, queryClient);

  it("opens a sub-run's parent the same way, where its page puts it", () => {
    const html = inAtelier(
      <RunParentLink parent={parent} spaceId="spc_a" className="md:hidden" />,
      memberSpaceClient(SPACES),
    );
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_p"');
    expect(html).toContain('title="Lancé par reporter #3"');
    expect(html).toContain("md:hidden");
  });

  it("reads and draws nothing for a run no run launched", () => {
    const queryClient = memberSpaceClient(SPACES);
    expect(link(queryClient, child())).toBe("");
    expect(isEnabled(queryOf(queryClient, PARENT_PATH))).toBe(false);
  });

  it("holds its place while the parent is read, then links it in the parent's own space", () => {
    const queryClient = memberSpaceClient(SPACES);
    expect(link(queryClient)).toContain("animate-pulse");
    queryClient.setQueryData(queryOf(queryClient, PARENT_PATH).queryKey, {
      ...parent,
      spaceId: "spc_b",
    });
    const html = link(queryClient);
    expect(html).toContain('href="/o/acme/s/spc_b/agents/@acme/reporter/runs/run_p"');
    // The stamped name stands in until the agents are read, then the name the card shows.
    expect(html).toContain('title="Lancé par reporter #3"');
    queryClient.setQueryData(agentsKeys.list("org_1", ACROSS_SPACES), [
      { id: "@acme/reporter", display_name: "Rapport trimestriel" },
    ]);
    const named = link(queryClient);
    expect(named).toContain('title="Lancé par Rapport trimestriel #3"');
    expect(named).toContain('<span class="truncate">Lancé par Rapport trimestriel #3</span>');
  });

  it("takes the parent from its page just left, with no read", () => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(runKeys.detail("org_1", "spc_a", "run_p"), parent);
    expect(link(queryClient)).toContain("Lancé par reporter #3");
    expect(queryOf(queryClient, PARENT_PATH).isStale()).toBe(false);
  });

  it("takes the parent its own row names, with no read, an inline one without its number", () => {
    const queryClient = memberSpaceClient(SPACES);
    const named = { ...launched, origin_run: { ...parent, runNumber: 1, package_ephemeral: true } };
    expect(link(queryClient, named)).toContain('title="Lancé par reporter"');
    expect(isEnabled(queryOf(queryClient, PARENT_PATH))).toBe(false);
  });

  it("draws nothing for a parent the reader cannot open", () => {
    const queryClient = memberSpaceClient(SPACES);
    link(queryClient);
    fail(queryClient, queryOf(queryClient, PARENT_PATH));
    expect(link(queryClient)).toBe("");
  });
});
