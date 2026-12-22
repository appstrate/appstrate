// SPDX-License-Identifier: Apache-2.0

/** « Utilisation » open on its calls: what it asks for, what a row says and leads to, the count. */

import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { ReactElement } from "react";
import { onlineManager } from "@tanstack/react-query";
import { pagedQueryKey } from "@appstrate/ui/keyset-paging";
import type { IntegrationCall, IntegrationUsage } from "../../../hooks/use-integration-usage.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost", search: "" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { sameJournal } = await import("../../../hooks/use-integration-usage.ts");
const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../../test/space-context.ts");
const { CallJournalSkeleton } = await import("../call-journal.tsx");
const { useColumnVisibility } = await import("../../../stores/column-visibility-store.ts");
const { IntegrationUsageTab } = await import("../usage-tab.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const NOW = new Date("2026-12-21T15:00:00Z");
beforeAll(() => setSystemTime(NOW));
afterAll(() => setSystemTime());
afterEach(() => onlineManager.setOnline(true));

const ID = "@acme/crm";
const READS = ["integrations:read", "integrations:configure", "agents:read", "runs:read"];

const CALL: IntegrationCall = {
  id: 7,
  createdAt: "2026-12-21T14:00:05.000Z",
  spaceId: "spc_a",
  connection_id: "c1",
  integration_package_id: ID,
  owner_type: "user",
  owner_id: "u_1",
  actor_type: "user",
  actor_id: "u_1",
  apiKeyId: null,
  auth_method: "run_token",
  runId: "run_1",
  chat_session_id: null,
  method: "POST",
  host: "crm.acme.test",
  outcome: "200",
  duration_ms: 340,
  mcp_method: "tools/call",
  tool_name: "list_deals",
  tool_error: false,
  request_id: null,
  called_at: null,
  call_id: null,
  origin: "agent",
  failed: false,
  agent_package_id: "@acme/triage",
  agent_name: "Triage",
  actor_name: null,
  connection_label: "Compte ventes",
};

const usageOf = (calls: number, failed = 0): IntegrationUsage => ({
  calls_recorded: true,
  retention_days: 90,
  calls_recorded_since: "2026-09-23T10:00:00.000Z",
  totals: { calls, failed, median_duration_ms: 180, active_agents: 1 },
  previous: null,
  days: [
    { date: "2026-12-20", calls: calls - 1, failed },
    { date: "2026-12-21", calls: 1, failed: 0 },
  ],
  callers: [
    {
      spaceId: "spc_a",
      origin: "agent",
      agent_package_id: "@acme/triage",
      name: "Triage",
      calls,
      failed,
      last_call_at: "2026-12-21T14:00:00.000Z",
    },
  ],
  callers_omitted: 0,
  tools: [
    { tool_name: "list_deals", method: null, host: null, calls, failed, median_duration_ms: 180 },
  ],
  tools_omitted: 0,
});

type Query = Record<string, unknown>;

/** Every read answers what `usage` and `calls` give for its query; `undefined` leaves it loading. */
function renderCalls({
  search = "",
  spanning = false,
  grants = READS,
  calls = [CALL],
  hasMore = false,
  next,
  usage = () => usageOf(1211),
  fails,
  paused = false,
  placedIn = ["spc_a", "spc_b"],
}: {
  search?: string;
  spanning?: boolean;
  grants?: string[];
  calls?: IntegrationCall[] | null;
  hasMore?: boolean;
  /** The second page, loaded. */
  next?: IntegrationCall[];
  usage?: (query: Query) => IntegrationUsage | undefined;
  /** The one read that failed: the list, or its count under the filters. */
  fails?: "calls" | "count";
  /** Offline: a read without an answer is paused, not fetching. */
  paused?: boolean;
  placedIn?: string[];
}) {
  const node = <IntegrationUsageTab packageId={ID} active placedIn={placedIn} />;
  const options = {
    spanning,
    rest: `integrations/${ID}` as const,
    search: `?view=calls${search && `&${search}`}#usage`,
  };
  const client = () => memberSpaceClient([testSpace("spc_a", grants), testSpace("spc_b", grants)]);
  // A first pass finds what the page asks for, a second one draws it answered.
  const probe = client();
  renderInSpace(node, { ...options, queryClient: probe });
  const asked = probe
    .getQueryCache()
    .getAll()
    .filter((read) => /\/(usage|calls)$/.test(String(read.queryKey[1])))
    // The other door's reads are in the cache too, disabled.
    .filter((read) => String(read.queryKey[1]).startsWith("/api/orgs/") === spanning)
    .map((read) => {
      const { params } = read.queryKey[read.queryKey.length - 1] as { params: { query: Query } };
      return { key: read.queryKey, path: String(read.queryKey[1]), query: params.query };
    });
  const answered = client();
  if (fails) answered.setDefaultOptions({ queries: { retryOnMount: false } });
  for (const { key, path, query } of asked) {
    const failed = path.endsWith("/calls") ? "calls" : query.failed ? "count" : undefined;
    if (fails && fails === failed)
      answered
        .getQueryCache()
        .build(answered, { queryKey: key, retry: false })
        .setState({
          status: "error",
          error: new ApiError("internal_error", "boom", 500),
          errorUpdateCount: 1,
        });
    else if (!path.endsWith("/calls")) answered.setQueryData(key, usage(query));
    else if (calls)
      answered.setQueryData(key, {
        pages: [
          { object: "list", data: calls, hasMore: hasMore || next !== undefined },
          ...(next ? [{ object: "list", data: next, hasMore }] : []),
        ],
        pageParams: next ? [undefined, String(calls[calls.length - 1]?.id)] : [undefined],
      });
  }
  onlineManager.setOnline(!paused);
  const html = renderInSpace(node, { ...options, queryClient: answered }).replace(
    /[\u00a0\u202f]/g,
    " ",
  );
  return {
    html,
    row: html.slice(html.indexOf("<tbody")).slice(0, html.indexOf("</tbody>")),
    usageQueries: asked.filter((r) => r.path.endsWith("/usage")).map((r) => r.query),
    list: asked.find((r) => r.path.endsWith("/calls")),
  };
}

describe("what the calls ask for", () => {
  it("nothing, for a role that does not configure the integration", () => {
    const { html, list, usageQueries } = renderCalls({ grants: ["integrations:read"] });
    expect(html).toContain('role="note"');
    expect(list).toBeUndefined();
    expect(usageQueries).toEqual([]);
  });

  it("the summary's own read and the list, unfiltered or on a day", () => {
    const { list, usageQueries } = renderCalls({});
    expect(usageQueries).toHaveLength(1);
    expect(list?.path).toBe("/api/integrations/calls");
    expect(list?.query).toMatchObject({
      integration_package_id: ID,
      limit: 50,
      start_date: usageQueries[0]!.start_date,
      end_date: NOW.toISOString(),
    });
    const day = renderCalls({ search: "day=2026-12-20" });
    expect(day.usageQueries).toEqual(usageQueries);
    const from = new Date(2026, 11, 20);
    expect(day.list?.query).toMatchObject({
      start_date: from.toISOString(),
      end_date: new Date(new Date(2026, 11, 21).getTime() - 1).toISOString(),
    });
  });

  it("the same filters of the list and of its count", () => {
    const filters = { tool_name: "list_deals", origin: "chat", failed: "true" };
    const { list, usageQueries } = renderCalls({
      search: "tool=list_deals&caller=chat&failed=true",
    });
    expect(usageQueries).toHaveLength(2);
    expect(usageQueries[1]).toMatchObject(filters);
    expect(list?.query).toMatchObject(filters);
  });

  it("the organization's routes and a pick of its spaces in « Tous les espaces »", () => {
    const { list, usageQueries } = renderCalls({ spanning: true, search: "space=spc_b" });
    expect(list?.path).toBe("/api/orgs/{orgId}/integrations/calls");
    expect(list?.query.spaceId).toEqual(["spc_b"]);
    expect(usageQueries[1]?.spaceId).toEqual(["spc_b"]);
    // A space names itself: its address narrows nothing.
    expect(renderCalls({ search: "space=spc_b" }).list?.query.spaceId).toBeUndefined();
  });
});

describe("the rows", () => {
  it("say when, who, what and how it ended, and lead to the run", () => {
    const { row } = renderCalls({});
    expect(row).toContain(`${new Date(CALL.createdAt).toLocaleTimeString("fr")}`);
    expect(row).toContain("Triage");
    expect(row).toContain("list_deals");
    expect(row).toContain("Réussi");
    expect(row).toContain('title="Réussi (200)"');
    expect(row).toContain("Compte ventes");
    expect(row).toContain('href="/o/acme/s/spc_a/agents/@acme/triage/runs/run_1"');
    expect(row).not.toContain("Atelier");
    expect(renderCalls({ spanning: true }).row).toContain("Atelier");
  });

  it("name a conversation and a request, link neither, and show an unknown outcome as it is", () => {
    const { row } = renderCalls({
      calls: [
        {
          ...CALL,
          runId: null,
          chat_session_id: "chat_1",
          origin: "chat",
          agent_package_id: null,
          agent_name: null,
          tool_name: null,
          mcp_method: null,
          method: "GET",
          outcome: "some_new_code",
          failed: true,
          connection_label: null,
        },
      ],
    });
    expect(row).toContain("Conversation");
    expect(row).toContain("GET crm.acme.test");
    expect(row).toContain(">some_new_code</span>");
    expect(row).toContain("—");
    expect(row).not.toContain("<a ");
    expect(row).not.toContain("chat_1");
  });
});

describe("the count", () => {
  it("is what is loaded of the filters' total, the day's under a day", () => {
    const more = (search = "") => renderCalls({ hasMore: true, search }).html;
    expect(more()).toContain("1 chargé sur 1 211");
    expect(more()).toContain("Charger plus");
    const { html } = renderCalls({ search: "day=2026-12-20" });
    expect(html).toContain("1 chargé sur 1 210");
    expect(html).toContain("dimanche 20 décembre : 1 210 appels");
  });

  it("never counts under the rows on screen, nor invents a total", () => {
    const two = [CALL, { ...CALL, id: 6 }];
    expect(renderCalls({ calls: two, usage: () => usageOf(1) }).html).toContain("2 chargés sur 2<");
    expect(renderCalls({ usage: () => undefined }).html).toContain("1 chargé<");
  });
});

describe("the pages", () => {
  it("follow one another under the count of them all", () => {
    const second = { ...CALL, id: 3, tool_name: "create_deal" };
    const { html, row } = renderCalls({ next: [second] });
    expect(row.indexOf("list_deals")).toBeLessThan(row.indexOf("create_deal"));
    expect(row).toContain("create_deal");
    expect(html).toContain("2 chargés sur 1 211");
    expect(html).not.toContain("Charger plus");
  });
});

describe("a read without an answer", () => {
  const error = i18n.t("common:error.generic");

  it("draws the list's failure, its count and its days kept", () => {
    const { html } = renderCalls({ fails: "calls" });
    expect(html).toContain(error);
    expect(html).toContain("Sur la période");
    expect(html).not.toContain("Aucun appel");
    expect(html).not.toContain("chargé");
  });

  it("draws the count's failure over the calls it could not count", () => {
    const { html, row } = renderCalls({ search: "failed=true", fails: "count" });
    expect(html).toContain(error);
    expect(row).toContain("list_deals");
    expect(html).toContain("1 chargé<");
  });

  it("waits offline rather than say there is no call", () => {
    const { html } = renderCalls({ calls: null, paused: true });
    expect(html).not.toContain("Aucun appel");
    expect(html).toContain("animate-pulse");
  });
});

describe("the filters", () => {
  it("always offer the days", () => {
    const { html } = renderCalls({ search: "tool=list_deals" });
    expect(html).toMatch(/<\/svg>Jour</);
  });

  it("name what the address holds, though the period does not", () => {
    const { html } = renderCalls({
      search: "tool=old_tool&caller=%40acme%2Fgone&day=2026-12-20&failed=true",
      usage: ({ failed }) => (failed ? usageOf(4, 4) : usageOf(1211)),
    });
    for (const name of ["old_tool", "@acme/gone", "dimanche 20 décembre", "Échecs seulement"])
      expect(html).toContain(name);
    expect(html).toContain("Réinitialiser");
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/gone"');
  });

  it("offer a way out of an empty result, and keep the period's own empty state without them", () => {
    const filtered = renderCalls({ calls: [], search: "tool=old_tool" }).html;
    expect(filtered).toContain("Aucun appel ne correspond à ces filtres");
    expect(filtered).toContain("Tout effacer");
    expect(renderCalls({ calls: [] }).html).toContain("Aucun appel enregistré du 22 nov.");
  });

  it("leave a visible way back to the summary, on its period", () => {
    const { html } = renderCalls({ search: "period=7d&tool=list_deals" });
    expect(html).toMatch(/<a[^>]*href="[^"]*crm\?period=7d#usage"[^>]*>Synthèse</);
  });
});

describe("sameJournal", () => {
  const key = (query: object, spaceId = "spc_a") =>
    pagedQueryKey("/api/integrations/calls", {
      params: {
        header: { "X-Org-Id": TEST_ORG.id, "X-Space-Id": spaceId },
        query: { integration_package_id: ID, ...query },
      },
    });

  it("keeps the rows while a filter or the period changes, never another integration's or space's", () => {
    expect(sameJournal(key({}), key({ failed: "true", start_date: "x" }))).toBe(true);
    expect(sameJournal(key({}), key({ integration_package_id: "@acme/mail" }))).toBe(false);
    expect(sameJournal(key({}), key({}, "spc_b"))).toBe(false);
  });
});

it("narrows to a space the integration was withdrawn from", () => {
  const { html, list } = renderCalls({
    spanning: true,
    search: "space=spc_b",
    placedIn: ["spc_a"],
  });
  expect(list?.query.spaceId).toEqual(["spc_b"]);
  expect(html).toContain("Studio");
});

it("waits in the final shape", () => {
  const { html } = renderCalls({ calls: null, usage: () => undefined });
  expect(html).toContain("Appels par jour");
  expect(html).toContain('aria-label="Appels"');
  expect(html).not.toContain("chargé");
});

it("waits with the columns the reader keeps", () => {
  const draw = (node: ReactElement) =>
    renderInSpace(node, { spanning: false, queryClient: memberSpaceClient([]) });
  let toggle: (id: string) => void = () => {};
  const Probe = () => {
    toggle = useColumnVisibility("integration-calls", []).menu.onToggle;
    return null;
  };
  draw(<Probe />);
  expect(draw(<CallJournalSkeleton narrowed={false} />)).toContain("Connexion");
  toggle("connection");
  expect(draw(<CallJournalSkeleton narrowed={false} />)).not.toContain("Connexion");
  draw(<Probe />);
  toggle("connection");
});
