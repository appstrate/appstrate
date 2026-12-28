// SPDX-License-Identifier: Apache-2.0

/** « Utilisation » open on its calls: what it asks for, what a row says and leads to, the count. */

import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { ReactElement } from "react";
import { onlineManager } from "@tanstack/react-query";
import type { IntegrationCall, IntegrationUsage } from "../../../hooks/use-integration-usage.ts";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { API_CALL, CALL } from "../../../test/integration-call-fixture.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost", search: "" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { openedFilters } = await import("../../../test/mount-node.tsx");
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

const usageOf = (calls: number, failed = 0): IntegrationUsage => ({
  calls_recorded: true,
  calls_recorded_since: "2026-09-23T10:00:00.000Z",
  totals: {
    calls,
    failed,
    median_duration_ms: 180,
    p95_duration_ms: 940,
    calling_agents: 1,
  },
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
  calls = [CALL],
  hasMore = false,
  next,
  usage = () => usageOf(1211),
  fails,
  paused = false,
  placedIn = ["spc_a", "spc_b"],
  packageId = ID,
  spaceId = "spc_a",
}: {
  search?: string;
  spanning?: boolean;
  calls?: IntegrationCall[] | null;
  hasMore?: boolean;
  /** The second page, loaded. */
  next?: IntegrationCall[];
  usage?: (query: Query) => IntegrationUsage | undefined;
  /** The one read that failed: the list, its count under the filters, or the whole period's. */
  fails?: "calls" | "count" | "period";
  /** Offline: a read without an answer is paused, not fetching. */
  paused?: boolean;
  placedIn?: string[];
  packageId?: `@${string}/${string}`;
  spaceId?: string;
}) {
  const node = <IntegrationUsageTab packageId={packageId} active placedIn={placedIn} />;
  const options = {
    spanning,
    spaceId,
    rest: `integrations/${packageId}` as const,
    search: `?view=calls${search && `&${search}`}#usage`,
  };
  const client = () => memberSpaceClient([testSpace("spc_a", READS), testSpace("spc_b", READS)]);
  // A first pass finds what the page asks for, a second one draws it answered.
  const probe = client();
  renderInSpace(node, { ...options, queryClient: probe });
  const asked = probe
    .getQueryCache()
    .getAll()
    .filter((read) => /\/(usage|calls)$/.test(String(read.queryKey[1])))
    // What is not asked for (the other door, a call when none is open) is in the cache too, disabled.
    .filter((read) => (read.options as { enabled?: boolean }).enabled !== false)
    .map((read) => {
      const { params } = read.queryKey[read.queryKey.length - 1] as { params: { query: Query } };
      return { read, key: read.queryKey, path: String(read.queryKey[1]), query: params.query };
    });
  const answered = client();
  if (fails) answered.setDefaultOptions({ queries: { retryOnMount: false } });
  for (const { key, path, query } of asked) {
    const failed = path.endsWith("/calls") ? "calls" : query.failed ? "count" : "period";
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
    else if (query.limit === 1) continue;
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
    client: answered,
    /** The filters it offers once their row is open, each with the values it names. */
    filters: () =>
      openedFilters(container(), node, {
        queryClient: answered,
        address: `/o/acme/s/${spanning ? "all" : spaceId}/${options.rest}${options.search}`,
      }),
    row: html.slice(html.indexOf("<tbody")).slice(0, html.indexOf("</tbody>")),
    usageQueries: asked.filter((r) => r.path.endsWith("/usage")).map((r) => r.query),
    list: asked.find((r) => r.path.endsWith("/calls") && r.query.limit !== 1),
    one: asked.filter((r) => r.query.limit === 1).map(({ path, query }) => ({ path, query })),
  };
}

describe("what the calls ask for", () => {
  it("the summary's own read and the list, unfiltered or on a day", () => {
    const { list, usageQueries } = renderCalls({});
    expect(usageQueries).toHaveLength(1);
    expect(list?.path).toBe("/api/integrations/calls");
    expect(list?.query).toMatchObject({
      integration_package_id: ID,
      limit: 50,
      start_date: usageQueries[0]!.start_date,
    });
    // The period is open: the server counts up to the moment it answers.
    expect([list?.query.end_date, usageQueries[0]!.end_date]).toEqual([undefined, undefined]);
    const day = renderCalls({ search: "day=2026-12-20" });
    expect(day.usageQueries).toEqual(usageQueries);
    const from = new Date(2026, 11, 20);
    expect(day.list?.query).toMatchObject({
      start_date: from.toISOString(),
      end_date: new Date(new Date(2026, 11, 21).getTime() - 1).toISOString(),
    });
  });

  it("the same later in the day, so that coming back finds its answers", () => {
    const keys = (search: string) => {
      const client = renderCalls({ search }).client;
      return client
        .getQueryCache()
        .getAll()
        .map((read) => read.queryHash);
    };
    const searches = ["", "failed=true", "day=2026-12-21"];
    const before = searches.map(keys);
    setSystemTime(new Date(NOW.getTime() + 60_000));
    expect(searches.map(keys)).toEqual(before);
    setSystemTime(NOW);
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
  it("say when, who, what and how it ended, and open on their detail", () => {
    const { row } = renderCalls({});
    expect(row).toContain(`${new Date(CALL.createdAt).toLocaleTimeString("fr")}`);
    expect(row).toContain("Triage");
    expect(row).toContain("list_deals");
    expect(row).toContain("Réussi");
    expect(row).toContain('title="Réussi (200)"');
    expect(row).toContain("bg-success/20");
    expect(row).toContain("Compte ventes");
    expect(row).toMatch(/<button type="button" aria-label="Détail de l’appel : Triage, [^"]+"/);
    expect(row).not.toContain("Atelier");
    expect(renderCalls({ spanning: true }).row).toContain("Atelier");
  });

  it("name a conversation and a request, and show no machine code", () => {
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
    expect(row).toContain(">Conversation<");
    expect(row).toContain("GET crm.acme.test");
    expect(row).toContain(">Échec</div>");
    expect(row).not.toContain("some_new_code");
    expect(row).toContain("—");
    expect(row).not.toContain("chat_1");
  });

  it("name who each call ran as, whatever made it, and no one where the name is withheld", () => {
    const { html, row } = renderCalls({
      calls: [
        { ...CALL, id: 9, actor_name: "Marie" },
        { ...API_CALL, id: 8, actor_type: "end_user", actor_name: "Client 42" },
        { ...CALL, id: 7, actor_name: null },
      ],
    });
    expect(html).toContain(">Exécuté par<");
    const cells = [...row.matchAll(/<td[^>]*data-column="actor"[^>]*>(.*?)<\/td>/g)].map(
      ([, cell]) => cell!,
    );
    expect(cells).toHaveLength(3);
    expect(cells[0]).toContain('title="Marie"');
    expect(cells[0]).toContain("lucide-user");
    expect(cells[1]).toContain('title="Client 42"');
    expect(cells[1]).toContain("lucide-building-2");
    expect(cells[2]).toContain("—");
  });

  it("open the same way whatever made the call, none leading elsewhere", () => {
    const noAgent = { agent_package_id: null, agent_name: null, tool_call_id: null };
    const calls = [
      CALL,
      API_CALL,
      { ...API_CALL, origin: "chat" as const, chat_session_id: "chat_1" },
      { ...CALL, ...noAgent, origin: "deleted_agent" as const },
      { ...CALL, ...noAgent, origin: "inline_run" as const },
    ].map((call, i) => ({ ...call, id: 10 - i }));
    const { row } = renderCalls({ calls });
    expect(row.split('aria-label="Détail de l’appel : ').length - 1).toBe(calls.length);
    expect(row).not.toContain("<a ");
  });
});

describe("a call", () => {
  it("its caller stopped is no failure, nor a success", () => {
    const { row } = renderCalls({ calls: [{ ...CALL, outcome: "cancelled" }] });
    expect(row).toContain(">Interrompu</div>");
    expect(row).toContain("bg-muted text-muted-foreground");
    expect(row).not.toContain("bg-success/20");
  });

  it("says its agent is deleted, whoever it ran as", () => {
    const deleted = { ...CALL, origin: "deleted_agent" as const, actor_name: "Marie" };
    const calls = [{ ...deleted, agent_name: null, agent_package_id: null }];
    expect(renderCalls({ calls }).row).toContain(">Agent supprimé<");
  });
});

describe("the open call", () => {
  it("is asked for by itself, so that the list may drop its row", () => {
    const query = { integration_package_id: ID, startingAfter: "8", limit: 1 };
    // Outside the period and the filters too.
    expect(renderCalls({ search: "call=7&failed=true&period=7d" }).one).toEqual([
      { path: "/api/integrations/calls", query },
    ]);
    expect(renderCalls({ search: "call=7", spanning: true }).one).toEqual([
      { path: "/api/orgs/{orgId}/integrations/calls", query },
    ]);
  });

  it("asks for nothing without one, or on what is no call's id", () => {
    for (const search of ["", "call=", "call=0", "call=abc", "call=1e3"])
      expect([search, renderCalls({ search }).one]).toEqual([search, []]);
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

  it("offers what the narrowed calls hold when the period itself was not read", async () => {
    const { html, filters } = renderCalls({ search: "failed=true", fails: "period" });
    expect(html).not.toContain(error);
    expect(await filters()).toEqual(expect.arrayContaining(["Outil", "Appelant"]));
  });

  it("waits offline rather than say there is no call", () => {
    const { html } = renderCalls({ calls: null, paused: true });
    expect(html).not.toContain("Aucun appel");
    expect(html).toContain("animate-pulse");
  });
});

describe("the filters", () => {
  it("always offer the days", async () => {
    expect(await renderCalls({ search: "tool=list_deals" }).filters()).toContain("Jour");
  });

  it("name what the address holds, though the period does not", async () => {
    const { html, filters } = renderCalls({
      search: "tool=old_tool&caller=%40acme%2Fgone&day=2026-12-20&failed=true",
      usage: ({ failed }) => (failed ? usageOf(4, 4) : usageOf(1211)),
    });
    expect(html).toContain("Réinitialiser");
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/gone"');
    const named = (await filters()).join(" ");
    for (const name of ["old_tool", "@acme/gone", "dimanche 20 décembre", "Échecs seulement"])
      expect(named).toContain(name);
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

it("keeps the rows while a filter or the period changes, never another journal's", () => {
  const list = (options: Parameters<typeof renderCalls>[0]) => renderCalls(options).list!.read;
  const keeps = (from: Parameters<typeof renderCalls>[0]) => {
    const { placeholderData } = list({}).options as {
      placeholderData: (rows: string, previous: unknown) => string | undefined;
    };
    return placeholderData("rows", list(from)) === "rows";
  };
  expect(keeps({ search: "failed=true&period=7d" })).toBe(true);
  expect(keeps({ packageId: "@acme/mail" })).toBe(false);
  expect(keeps({ spaceId: "spc_b" })).toBe(false);
  expect(keeps({ spanning: true })).toBe(false);
});

it("narrows to a space the integration was withdrawn from", async () => {
  const { filters, list } = renderCalls({
    spanning: true,
    search: "space=spc_b",
    placedIn: ["spc_a"],
  });
  expect(list?.query.spaceId).toEqual(["spc_b"]);
  expect((await filters()).join(" ")).toContain("Studio");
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
  expect(draw(<CallJournalSkeleton />)).toContain("Connexion");
  toggle("connection");
  expect(draw(<CallJournalSkeleton />)).not.toContain("Connexion");
  draw(<Probe />);
  toggle("connection");
});
