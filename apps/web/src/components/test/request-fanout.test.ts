// SPDX-License-Identifier: Apache-2.0

/**
 * Guards on the request patterns this codebase removed, each of which is
 * a one-line edit away from coming back:
 *
 *  1. the dashboard mounting `<RunList>` under a run query it already made
 *     (two `GET /api/runs` per page view, two `COUNT`s, for the same rows);
 *  2. the notification queries polling every 30s, which is only safe to slow
 *     down while the realtime stream reconciles them on reconnect — the SSE
 *     protocol has no replay, so dropping the reconnect-side invalidation would
 *     leave a badge stale for a full poll interval;
 *  3. the reconciliation running on the FIRST connect too, which issued every
 *     notification and chat-session query twice on every page load;
 *  4. the agent page fetching the agent's runs a second time, unpaginated and
 *     under a key of its own, to learn whether there is any;
 *  5. a launch refetching the run lists of the page it is leaving;
 *  6. a skill or integration page reading the lists only an agent page shows.
 *
 * Mostly source-scanned: a pattern that is a page's composition (which list
 * mounts under which) has no observable besides its source. The agent page's
 * run probe is rendered instead, and read off the query cache it fills.
 */

import { describe, it, expect } from "bun:test";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

// The stores read `localStorage` at module init, and the agent page's hook reads the app config.
installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});

const { broadRunKeys, orgRunKeys, trackStreamGaps } =
  await import("../../hooks/use-global-run-sync.ts");
const { ACROSS_SPACES, removeOrgScopedQueries } = await import("../../lib/query-keys.ts");
const { RESOURCE_READS } = await import("../../api/resource-reads.ts");
const { SESSIONS_QUERY_KEY } = await import("@appstrate/module-chat/unread");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { reporter } = await import("../../test/agent-detail.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { useAgentActions } = await import("../package-detail/use-agent-actions.tsx");

type InvalidateCall = { queryKey: readonly unknown[] } | { predicate: unknown };

/** A real cache whose invalidations are recorded instead of run. */
function recordingReconciler() {
  const calls: InvalidateCall[] = [];
  const qc = new QueryClient();
  qc.invalidateQueries = ((filters: InvalidateCall) => {
    calls.push(filters);
    return Promise.resolve();
  }) as QueryClient["invalidateQueries"];
  return {
    qc,
    calls,
    /** Every key-addressed call, serialized. */
    keys: () =>
      calls.flatMap((call) => ("queryKey" in call ? [JSON.stringify(call.queryKey)] : [])),
    /** Open a stream over `scope`, as one run of the hook's effect does. */
    open: (scope = "org_1/spc_1") => trackStreamGaps(() => qc, "org_1", scope),
  };
}

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf-8");

/**
 * Source with comments removed. The removed patterns are NAMED in the comments
 * that explain why they were removed, so an absence assertion against the raw
 * file would fail on its own documentation.
 */
const code = (source: string) =>
  source
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "") // JSX comment expressions
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

const DASHBOARD = read("../../pages/dashboard.tsx");
const RUN_LIST = read("../run-list.tsx");
const DASHBOARD_CONTENT = read("../../pages/dashboard-content.tsx");
const RUNS_TABLE = read("../runs-table.tsx");
const GLOBAL_SYNC = read("../../hooks/use-global-run-sync.ts");
const AGENT_ACTIONS = read("../package-detail/use-agent-actions.tsx");
const ACTIONS_DROPDOWN = read("../package-detail/package-actions-dropdown.tsx");
const MUTATIONS = read("../../hooks/use-mutations.ts");

describe("dashboard reuses its own runs", () => {
  it("renders the rows it already holds, not a second fetching list", () => {
    // The page hands its own rows down and the presentation layer trims them
    // (rendered in `pages/test/dashboard.test.tsx`); what must never appear on
    // either side is the FETCHING list, which would issue a second query for
    // rows the page is already holding.
    expect(code(DASHBOARD)).not.toMatch(/<RunList[\s/>]/);
    expect(code(DASHBOARD_CONTENT)).not.toMatch(/<RunList[\s/>]/);
    expect(DASHBOARD_CONTENT).toContain("runs.slice(0, 7)");
  });

  it("requests only the recent feed, the cards' figures and the independent running count", () => {
    // `spanning-spaces-pages.test.tsx` checks the scope, status and limit of the three keys.
    expect([...DASHBOARD.matchAll(/useFirstRunsPage\(/g)]).toHaveLength(3);
  });

  it("keeps the table free of queries, and the fetching list exported", () => {
    // The split must not have turned the paginated list into a dead export:
    // the runs page, the agent tab and the schedule detail all rely on it. And the
    // table must stay row-taking — the day it fetches for itself, mounting it
    // under a page that already has the rows brings the duplicate query back.
    expect(RUN_LIST).toContain("export function RunList(");
    expect(RUNS_TABLE).toContain("export function RunsTable(");
    expect(code(RUNS_TABLE)).not.toContain("useQuery");
    expect(code(RUNS_TABLE)).not.toContain("useRuns");
  });
});

const PACKAGE_ID = "@acme/reporter";
const RUN_DEEDS = ["agents:read", "agents:run", "runs:delete", "runs:read-all"];

/** The run queries the agent page's actions hook builds over a detail read in `spc_a`: each key, and whether it may fetch. */
function agentPageRunQueries({ overview, lastRun }: { overview: boolean; lastRun: boolean }) {
  const qc = memberSpaceClient(["spc_a", "spc_b", "spc_c"].map((id) => testSpace(id, RUN_DEEDS)));
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
    reporter({
      active: true,
      home_space_id: "spc_a",
      space_ids: ["spc_a", "spc_b", "spc_c"],
      last_run: lastRun
        ? {
            id: "run_1",
            status: "success",
            answered: false,
            message_field: null,
            of_assistant: false,
            started_at: "2026-11-01T00:00:00Z",
            duration: 1,
          }
        : null,
    }),
  );
  function Probe() {
    useAgentActions(PACKAGE_ID);
    return null;
  }
  renderInSpace(createElement(Probe), { spanning: overview, queryClient: qc });
  return qc
    .getQueryCache()
    .findAll({ queryKey: ["paginated-runs"] })
    .map((query) => ({
      key: query.queryKey,
      enabled: (query.options as { enabled?: unknown }).enabled !== false,
    }));
}

describe("agent page", () => {
  it("keeps the presentation free of run queries", () => {
    expect(code(AGENT_ACTIONS)).not.toMatch(/use(FirstRunsPage|Runs)\(/);
    expect(code(ACTIONS_DROPDOWN)).not.toMatch(/use(FirstRunsPage|Runs)\(/);
  });

  it("reads whether the agent has runs off the detail it already holds, with a space selected", () => {
    // No run list is read to learn it: whatever the hook builds stays switched off.
    for (const lastRun of [true, false]) {
      const enabled = agentPageRunQueries({ overview: false, lastRun }).filter((q) => q.enabled);
      expect(enabled).toEqual([]);
    }
  });

  it("reads it across spaces in « Tous les espaces », never one probe per space", () => {
    const enabled = agentPageRunQueries({ overview: true, lastRun: true }).filter(
      (query) => query.enabled,
    );
    // The latest run and the runs in flight, both across spaces: two reads for three spaces.
    expect(enabled).toHaveLength(2);
    for (const { key } of enabled) expect(key[2]).toBe(ACROSS_SPACES);
  });

  it("marks the run lists stale on launch without refetching the page being left", () => {
    const launch = MUTATIONS.slice(
      MUTATIONS.indexOf("function useRunAgent("),
      MUTATIONS.indexOf("export function useRunLauncher("),
    );
    const invalidations = [...code(launch).matchAll(/invalidateQueries\(([^)]*)\)/g)].map(
      (m) => m[1]!,
    );
    expect(invalidations).toEqual(['{ queryKey: paginatedRunsKeys.all, refetchType: "none" }']);
  });
});

describe("the agent page", () => {
  // The org's models are shown only by the agent's Configuration. The page itself does not read
  // them: the configuration sections and the model alert each read their own.
  it("does not read the model list", () => {
    const detail = read("../../pages/agent-detail.tsx");
    expect(detail).not.toContain("useModels(");
    expect(detail).toContain("<ModelRequiredAlert");
  });
});

describe("notification freshness", () => {
  // Every write of a notification row is announced on the change feed, which re-reads the feed
  // and its count, and re-reads what is on screen after a gap: neither the run stream nor a
  // write re-reads the bell itself (a second read of what the feed already re-reads).
  it("leaves the bell to the change feed", () => {
    expect(RESOURCE_READS.notification).toEqual(
      expect.arrayContaining([
        "/api/orgs/{orgId}/notifications",
        "/api/orgs/{orgId}/notifications/unread-count",
      ]),
    );
    const { keys, open } = recordingReconciler();
    const stream = open();
    stream.connected(0);
    stream.connected(1_000);
    expect(keys().filter((key) => key.includes("/notifications"))).toEqual([]);
    expect(GLOBAL_SYNC).not.toContain("invalidateNotificationQueries");
  });
});

describe("run cache reconciliation on reconnect", () => {
  // `run_update` frames missed while the stream was down left the page reading
  // "running" under a bell that said "finished". The chat sessions list is the
  // signal-only family re-read on every gap.
  const CHAT = (call: unknown) =>
    typeof call === "object" &&
    call !== null &&
    "predicate" in call &&
    (call.predicate as (q: { queryKey: unknown[] }) => boolean)({
      queryKey: [...SESSIONS_QUERY_KEY],
    });

  it("reconciles nothing on the first connect, which opens beside the mount's own queries", () => {
    const { calls, open } = recordingReconciler();
    open().connected(0);
    expect(calls).toHaveLength(0);
  });

  // A switch of org, space or persona creates its caches beside the new
  // stream, exactly as a page load does: reconciling there refetched everything
  // the switch had just fetched.
  it("reconciles nothing on the first connect over a scope no stream covered yet", () => {
    const { calls, open } = recordingReconciler();
    open("org_1/spc_1").connected(0);
    open("org_1/spc_2").connected(1_000);
    expect(calls).toHaveLength(0);
  });

  // Back on a scope within `staleTime`, its caches are served as they were
  // left, and no stream listened for them meanwhile.
  it("reconciles a scope a stream covered, left, and comes back to", () => {
    const { calls, open } = recordingReconciler();
    open("org_1/spc_1").connected(0);
    open("org_1/spc_2").connected(1_000);
    open("org_1/spc_1").connected(2_000);
    expect(calls.some(CHAT)).toBe(true);
  });

  // The memory must outlive the cache's own collection delay: a stream that
  // stayed up longer than that still leaves a gap behind when it reopens.
  it("still knows a covered scope after the cache's collection delay", async () => {
    const calls: unknown[] = [];
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: 5 } } });
    qc.invalidateQueries = (filters) => {
      calls.push(filters);
      return Promise.resolve();
    };
    trackStreamGaps(() => qc, "org_1", "org_1/spc_1").connected(0);
    expect(qc.getQueryDefaults(["realtime-covered", "org_1/spc_1"]).gcTime).toBe(Infinity);

    await new Promise((resolve) => setTimeout(resolve, 40));
    trackStreamGaps(() => qc, "org_1", "org_1/spc_1").connected(1_000);
    expect(calls.length).toBeGreaterThan(0);
  });

  // StrictMode's first effect run, or a switch faster than the round trip.
  it("keeps no trace of a stream aborted before it connected", () => {
    const { calls, open } = recordingReconciler();
    open("org_1/spc_1");
    open("org_1/spc_1").connected(0);
    expect(calls).toHaveLength(0);
  });

  // The memory lives in the cache it speaks for: an org switch or a role
  // preview removes every query, and the scope is new again.
  it("forgets a scope whose caches were wiped", () => {
    const { qc, calls, open } = recordingReconciler();
    open("org_1/spc_1").connected(0);
    removeOrgScopedQueries(qc);
    open("org_1/spc_1").connected(1_000);
    expect(calls).toHaveLength(0);
  });

  // Seen in the browser on a switch back to a space: the mount read of each
  // badge was cancelled by the reconciliation and issued a second time.
  it("lets a read already in flight finish instead of issuing it again", async () => {
    const qc = new QueryClient();
    const key = [...SESSIONS_QUERY_KEY];
    let fetches = 0;
    let settle: (count: number) => void = () => {};
    new QueryObserver(qc, {
      queryKey: key,
      queryFn: () => {
        fetches++;
        return new Promise<number>((resolve) => (settle = resolve));
      },
    }).subscribe(() => {});
    const reopen = () => {
      const stream = trackStreamGaps(() => qc, "org_1", "org_1/spc_1");
      stream.missed();
      stream.connected(0);
    };

    reopen();
    expect(fetches).toBe(1);

    // Once that read has landed, the next gap does refetch it.
    settle(3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    reopen();
    expect(fetches).toBe(2);
  });

  // The mount's queries are as old as the whole backoff by the time a stream
  // finally opens: that first SUCCESSFUL connect is not the first attempt.
  it("reconciles on the first successful connect when an attempt failed before it", () => {
    const { calls, open } = recordingReconciler();
    const stream = open();
    stream.missed();
    stream.connected(0);
    expect(calls.some(CHAT)).toBe(true);
  });

  it("reconciles the run families on a reconnect, at most once per interval", () => {
    const { keys, calls, open } = recordingReconciler();
    const stream = open();
    stream.connected(0);
    stream.connected(20_000);
    for (const key of orgRunKeys("org_1")) expect(keys()).toContain(JSON.stringify(key));
    expect(keys()).toContain('["run"]');

    // A stream dropped again within the interval still owes the signal-only
    // families (badges, chat), not a second sweep of the run caches.
    const afterFirst = calls.length;
    stream.connected(21_000);
    const second = calls.slice(afterFirst);
    expect(second.length).toBeGreaterThan(0);
    expect(second.some((call) => "queryKey" in call && call.queryKey[0] === "run")).toBe(false);
  });

  // The server ends the stream when the caller's grants may have moved: a drop re-reads what the
  // channels derive from (the spaces, and the org role off the pinned `["orgs"]` listing).
  it("re-reads the spaces and the organizations on a drop, at most once per interval", () => {
    const { keys, open } = recordingReconciler();
    const count = (key: string) => keys().filter((k) => k === key).length;
    const stream = open();
    stream.connected(0);
    expect(count('["get","/api/spaces"]')).toBe(0);
    stream.missed(1_000);
    stream.missed(2_000);
    expect([count('["get","/api/spaces"]'), count('["orgs"]')]).toEqual([1, 1]);
    stream.missed(12_000);
    expect([count('["get","/api/spaces"]'), count('["orgs"]')]).toEqual([2, 2]);
  });

  it("reconciles every run family of a space's frame, org-wide", () => {
    // The throttled per-frame keys narrow to one space; after a gap the frames of ANY space may
    // be lost, so each family's key must be a prefix of one the reconciliation refetches.
    const reconciled = orgRunKeys("org_1").map((key) => JSON.stringify(key));
    expect(reconciled).toEqual([
      '["paginated-runs","org_1"]',
      '["agents","org_1"]',
      '["packages","agents","org_1"]',
      '["get","/api/runs"]',
      '["get","/api/orgs/{orgId}/runs"]',
      '["get","/api/orgs/{orgId}/runs/summary"]',
      '["get","/api/orgs/{orgId}/runs/{id}"]',
      '["run-tree"]',
      '["run-conversation"]',
    ]);
    for (const key of broadRunKeys("org_1", "spc_1")) {
      const covered = orgRunKeys("org_1").some((prefix) =>
        prefix.every((part, i) => part === key[i]),
      );
      expect(covered).toBe(true);
    }
  });
});
