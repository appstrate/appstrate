// SPDX-License-Identifier: Apache-2.0

/** Both sides of a launch by a run: the runs its page lists, and a launched run's way back. */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryObserver, type QueryClient } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
import type { EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { RunChildrenCard } = await import("../run-children-card.tsx");
const { RunExecutionView } = await import("../run-execution-view.tsx");
const { RunParentLink } = await import("../run-parent-link.tsx");
const { RunSnapshotInspector } = await import("../run-snapshot-inspector.tsx");
const { createBroadInvalidator, handleSSEMessage } =
  await import("../../../hooks/use-global-run-sync.ts");
const { ACROSS_SPACES, agentsKeys, runKeys } = await import("../../../lib/query-keys.ts");
const { makeRun } = await import("../../../test/run-fixture.ts");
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
const TITLE = "Runs lancés";

const inAtelier = (node: React.ReactElement, queryClient: QueryClient) =>
  renderInSpace(node, { queryClient, spanning: false, rest: "runs" });

const card = (queryClient: QueryClient, launched: number | null) =>
  inAtelier(<RunChildrenCard run={parent} launched={launched} />, queryClient);

const queryOf = (queryClient: QueryClient, path: string) =>
  queryClient
    .getQueryCache()
    .getAll()
    .find((query) => query.queryKey[1] === path)!;
const listOf = (queryClient: QueryClient) => queryOf(queryClient, "/api/orgs/{orgId}/runs");
const isEnabled = (query: { options: object }) =>
  (query.options as { enabled?: unknown }).enabled !== false;

const page = (data: EnrichedRun[], total = data.length) => ({
  object: "list",
  data,
  total,
  hasMore: total > data.length,
});

/** A client whose list of child runs answered `data`. */
function answered(data: EnrichedRun[], total?: number): QueryClient {
  const queryClient = memberSpaceClient(SPACES);
  card(queryClient, 1);
  queryClient.setQueryData(listOf(queryClient).queryKey, page(data, total));
  return queryClient;
}

function fail(queryClient: QueryClient, query: { queryKey: readonly unknown[] }) {
  queryClient.setQueryDefaults(query.queryKey, { retryOnMount: false });
  queryClient
    .getQueryCache()
    .find({ queryKey: query.queryKey })!
    .setState({ status: "error", fetchStatus: "idle", error: new ApiError("internal", "x", 500) });
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

let get: ReturnType<typeof spyOn> | undefined;
afterEach(() => get?.mockRestore());

describe("RunChildrenCard", () => {
  it("asks for nothing and draws nothing when the transcript records no launch", () => {
    const queryClient = memberSpaceClient(SPACES);
    expect(card(queryClient, 0)).toBe("");
    expect(isEnabled(listOf(queryClient))).toBe(false);
  });

  it("holds one row per recorded launch while the list is read", () => {
    const queryClient = memberSpaceClient(SPACES);
    const html = card(queryClient, 3);
    expect(html).toContain(TITLE);
    expect(count(html, "<li")).toBe(3);
    expect(isEnabled(listOf(queryClient))).toBe(true);
  });

  it("asks the list, holding no row, when the transcript cannot say", () => {
    const queryClient = memberSpaceClient(SPACES);
    expect(card(queryClient, null)).toBe("");
    expect(isEnabled(listOf(queryClient))).toBe(true);
    expect(card(answered([]), null)).toBe("");
    expect(card(answered([child()]), null)).toContain("Run #7");
  });

  it("says a failed read, never that the run launched nothing", () => {
    const queryClient = memberSpaceClient(SPACES);
    card(queryClient, 1);
    fail(queryClient, listOf(queryClient));
    const html = card(queryClient, 1);
    expect(html).toContain(TITLE);
    expect(html).toContain("Une erreur est survenue.");
    expect(html).not.toContain("<li");
  });

  it("names each agent as the run list does, in the link and in full on hover", () => {
    const queryClient = answered([
      child(),
      child({ id: "run_i", packageId: "@inline/r-1", package_ephemeral: true, agent_name: null }),
      child({ id: "run_d", packageId: null, agent_name: null }),
    ]);
    queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), [
      { id: "@acme/reporter", display_name: "Rapport trimestriel" },
    ]);
    const html = card(queryClient, 3);
    const links = html.match(/<a .*?<\/a>/gs) ?? [];
    expect(links).toHaveLength(2);
    expect(links[0]).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_c"');
    expect(links[0]).toContain('title="Rapport trimestriel"');
    expect(links[0]!.replace(/<[^>]*>/g, " ")).toMatch(/Rapport trimestriel\s+Run #7\s+succès/);
    expect(links[1]).toContain("Inline");
    // No agent left to live under: named, not linked.
    expect(html).toContain("Agent supprimé");
    expect(html).not.toContain("run_d");
  });

  it("names the space of a run launched into another one, and opens it there", () => {
    const html = card(answered([child(), child({ id: "run_b", spaceId: "spc_b" })]), 2);
    expect(html).toContain('href="/o/acme/s/spc_b/agents/@acme/reporter/runs/run_b"');
    expect(html).toContain("Studio");
    expect(html).not.toContain("Atelier");
  });

  it("says how many runs it leaves out, and only then", () => {
    expect(card(answered([child()], 140), 140)).toContain(
      "1 runs affichés sur 140, les plus récents.",
    );
    expect(card(answered([child()]), 1)).not.toContain("affichés sur");
  });

  it("follows a child from running to ended on the organization's stream", async () => {
    const queryClient = answered([child({ status: "running" })]);
    expect(card(queryClient, 1)).toContain("en cours");
    get = spyOn(client, "GET").mockResolvedValue({
      data: page([child({ status: "failed" })]),
      response: new Response(),
    });
    const query = listOf(queryClient);
    // The mounted card: a static render subscribes to nothing.
    const observer = new QueryObserver(queryClient, {
      ...(query.options as object),
      queryKey: query.queryKey,
      staleTime: Infinity,
    });
    const refreshed = new Promise<void>((resolve) => {
      observer.subscribe((result) => {
        if (!result.isFetching && get!.mock.calls.length > 0) resolve();
      });
    });
    const broad = createBroadInvalidator(() => queryClient, 0);
    const frame: RunUpdateEvent = {
      operation: "UPDATE",
      id: "run_c",
      packageId: "@acme/reporter",
      status: "failed",
      userId: "u_1",
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_a",
      scheduleId: null,
      rootRunId: null,
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: null,
      duration: null,
    };
    handleSSEMessage(queryClient, broad, "org_1", JSON.stringify(frame));
    await refreshed;
    observer.destroy();
    broad.dispose();
    const html = card(queryClient, 1);
    expect(html).toContain("échoué");
    expect(html).not.toContain("en cours");
  });

  it("closes the overview, so its arrival moves no other card", () => {
    const overview = (launchedRuns: number, queryClient: QueryClient) =>
      inAtelier(
        <RunSnapshotInspector
          run={parent}
          turns={[]}
          journalCounts={{ messages: 0, tools: 0, steps: 0, warnings: 0, errors: 0 }}
          launchedRuns={launchedRuns}
          structuredOutput={null}
          journalLoading={false}
          memoryChangeCount={0}
          memoryLoading={false}
          modelFallback={null}
          errorReason={null}
          onOpenJournal={() => {}}
          onOpenResults={() => {}}
        />,
        queryClient,
      );
    const titles = (html: string) =>
      [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(([, title]) => title);
    const without = titles(overview(0, memberSpaceClient(SPACES)));
    expect(without).not.toContain(TITLE);
    expect(titles(overview(1, answered([child()])))).toEqual([...without, TITLE]);
  });
});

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
  const journal = (queryClient: QueryClient, entries = cancelled) =>
    inAtelier(
      <RunExecutionView
        run={published({ id: "run_p", status: "success" })}
        transcript={
          {
            entries,
            live: [],
            lastId: "3",
            settled: [],
            status: "ready",
          } as unknown as TranscriptReading
        }
      />,
      queryClient,
    );

  it("says how the child ended off the overview's own list, no other read", () => {
    const queryClient = answered([child({ status: "cancelled" })]);
    const queries = queryClient.getQueryCache().getAll().length;
    const html = journal(queryClient);
    expect(html).toContain('data-run-id="run_c"');
    expect(html).toContain("annulé");
    const lists = queryClient.getQueryCache().findAll({ queryKey: listOf(queryClient).queryKey });
    expect(lists).toHaveLength(1);
    expect(queryClient.getQueryCache().getAll().length).toBe(queries);
  });

  it("says how long the child took, its tools and its sub-agents, a failure among them", () => {
    const queryClient = answered([
      child({
        status: "success",
        duration: 72_000,
        tool_call_count: 14,
        sub_runs: {
          total: 3,
          active: 0,
          failed: 1,
          cost: null,
          cost_pricing_status: null,
          tool_call_count: null,
        },
      }),
    ]);
    const text = journal(queryClient)
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
    expect(text).toContain("terminé · 1 min 12 s · 14 outils · 3 sous-agents (1 échec)");
    const { fields } = (
      listOf(queryClient).queryKey[2] as { params: { query: { fields: string } } }
    ).params.query;
    expect(fields.split(",")).toEqual(
      expect.arrayContaining(["status", "duration", "tool_call_count", "sub_runs"]),
    );
  });

  it("asks for nothing when the run launched none", () => {
    const queryClient = memberSpaceClient(SPACES);
    journal(queryClient, []);
    expect(isEnabled(listOf(queryClient))).toBe(false);
  });
});

describe("RunParentLink", () => {
  const PARENT_PATH = "/api/orgs/{orgId}/runs/{id}";
  // No `root_run_id`: launched through the MCP server, and listed by the parent's card all the same.
  const launched = child({ origin_run_id: "run_p", root_run_id: null });
  const link = (queryClient: QueryClient, run = launched) =>
    inAtelier(<RunParentLink run={run} />, queryClient);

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
    expect(html).toContain('title="Lancé par reporter, run #3"');
    queryClient.setQueryData(agentsKeys.list("org_1", ACROSS_SPACES), [
      { id: "@acme/reporter", display_name: "Rapport trimestriel" },
    ]);
    const named = link(queryClient);
    expect(named).toContain('title="Lancé par Rapport trimestriel, run #3"');
    expect(named).toContain('<span class="truncate">Lancé par Rapport trimestriel, run #3</span>');
  });

  it("takes the parent from its page just left, with no read", () => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(runKeys.detail("org_1", "spc_a", "run_p"), parent);
    expect(link(queryClient)).toContain("Lancé par reporter, run #3");
    expect(queryOf(queryClient, PARENT_PATH).isStale()).toBe(false);
  });

  it("draws nothing for a parent the reader cannot open", () => {
    const queryClient = memberSpaceClient(SPACES);
    link(queryClient);
    fail(queryClient, queryOf(queryClient, PARENT_PATH));
    expect(link(queryClient)).toBe("");
  });
});
