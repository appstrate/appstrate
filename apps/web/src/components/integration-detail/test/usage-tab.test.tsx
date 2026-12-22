// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's « Utilisation »: which spaces it reads, for whom, and what it says when a figure,
 * a caller's name or a part of the history is not known.
 */

import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { IntegrationUsage, UnusedAccess } from "../../../hooks/use-integration-usage.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost", search: "" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../../test/space-context.ts");
const { readerTimeZone, usageRange } = await import("../../../lib/usage-period.ts");
const { formatDuration } = await import("../../../lib/format-duration.ts");
const { IntegrationUsageTab } = await import("../usage-tab.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const NOW = new Date("2026-12-21T15:00:00Z");
beforeAll(() => setSystemTime(NOW));
afterAll(() => setSystemTime());

const ID = "@acme/crm";
const READS = ["integrations:read", "integrations:configure", "agents:read"];

const USAGE: IntegrationUsage = {
  calls_recorded: true,
  retention_days: 90,
  calls_recorded_since: "2026-09-23T10:00:00.000Z",
  totals: {
    calls: 1200,
    failed: 30,
    median_duration_ms: 180,
    p95_duration_ms: 4200,
    calling_agents: 4,
  },
  previous: { calls: 1000, failed: 30 },
  days: [
    { date: "2026-12-20", calls: 400, failed: 10 },
    { date: "2026-12-21", calls: 800, failed: 20 },
  ],
  callers: [
    {
      spaceId: "spc_a",
      origin: "agent",
      agent_package_id: "@acme/triage",
      name: "Triage",
      calls: 1100,
      failed: 30,
      last_call_at: "2026-12-21T14:00:00.000Z",
    },
    {
      spaceId: "spc_a",
      origin: "agent",
      agent_package_id: null,
      name: null,
      calls: 60,
      failed: 0,
      last_call_at: "2026-12-21T13:00:00.000Z",
    },
    {
      spaceId: "spc_a",
      origin: "chat",
      agent_package_id: null,
      name: null,
      calls: 40,
      failed: 0,
      last_call_at: "2026-12-20T14:00:00.000Z",
    },
  ],
  callers_omitted: 0,
  tools: [
    {
      tool_name: "list_deals",
      method: null,
      host: null,
      calls: 1200,
      failed: 30,
      median_duration_ms: 180,
    },
  ],
  tools_omitted: 0,
};

const NO_CALL: IntegrationUsage = {
  ...USAGE,
  totals: {
    calls: 0,
    failed: 0,
    median_duration_ms: null,
    p95_duration_ms: null,
    calling_agents: 0,
  },
  previous: null,
  callers: [],
  tools: [],
};

const ACCESS: UnusedAccess = {
  calls_recorded: true,
  calls_recorded_since: "2026-09-23T10:00:00.000Z",
  declaring_agents: 3,
  unattributed_calls: 0,
  agents_without_call: [
    {
      spaceId: "spc_a",
      agent_package_id: "@acme/digest",
      name: "Digest",
      version_created_at: "2026-12-20T10:00:00.000Z",
    },
  ],
  agents_with_unused_tools: [
    {
      spaceId: "spc_a",
      agent_package_id: "@acme/triage",
      name: "Triage",
      version_created_at: null,
      tools: ["delete_deal"],
    },
  ],
};

interface Case {
  usage?: IntegrationUsage;
  access?: UnusedAccess;
  period?: "7d" | "30d" | "90d";
  spanning?: boolean;
  /** Grants in Atelier, then in Studio. */
  grants?: [string[], string[]];
  active?: boolean;
  placedIn?: string[];
  usageError?: Error;
  view?: "summary" | "calls";
}

function renderTab({
  usage,
  access,
  period = "30d",
  spanning = false,
  grants = [READS, READS],
  active = true,
  placedIn = ["spc_a", "spc_b"],
  usageError,
  view = "summary",
}: Case) {
  const qc = memberSpaceClient([testSpace("spc_a", grants[0]), testSpace("spc_b", grants[1])]);
  const range = usageRange(period, NOW.getTime(), readerTimeZone());
  const query = {
    start_date: range.start.toISOString(),
    timezone: range.timeZone,
  };
  const here = {
    path: { packageId: ID },
    header: { "X-Org-Id": TEST_ORG.id, "X-Space-Id": "spc_a" },
  };
  const across = { path: { orgId: TEST_ORG.id, scope: "@acme", name: "crm" } };
  const usageKey = spanning
    ? $api.queryOptions("get", "/api/orgs/{orgId}/integrations/{scope}/{name}/usage", {
        params: { ...across, query },
      }).queryKey
    : $api.queryOptions("get", "/api/integrations/{packageId}/usage", {
        params: { ...here, query },
      }).queryKey;
  const accessKey = spanning
    ? $api.queryOptions("get", "/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access", {
        params: across,
      }).queryKey
    : $api.queryOptions("get", "/api/integrations/{packageId}/unused-access", { params: here })
        .queryKey;
  if (usage) qc.setQueryData(usageKey, usage);
  if (access) qc.setQueryData(accessKey, access);
  if (usageError) {
    qc.setDefaultOptions({ queries: { retryOnMount: false } });
    const failed = qc.getQueryCache().build(qc, { queryKey: usageKey, retry: false });
    failed.setState({
      status: "error",
      error: usageError,
      fetchStatus: "idle",
      errorUpdateCount: 1,
    });
  }
  const html = renderInSpace(
    <IntegrationUsageTab packageId={ID} active={active} placedIn={placedIn} />,
    {
      spanning,
      queryClient: qc,
      rest: `integrations/${ID}`,
      search: `${view === "calls" ? "?view=calls" : period === "30d" ? "" : `?period=${period}`}#usage`,
    },
  );
  const reads = qc
    .getQueryCache()
    .getAll()
    .filter((read) => /\/(usage|unused-access)$/.test(String(read.queryKey[1])));
  /** The paths the tab asks for: a disabled read is in the cache too, and sends nothing. */
  const asked = reads
    .filter((read) => (read.options as { enabled?: boolean }).enabled !== false)
    .map((read) => read.queryKey[1]);
  return { html, reads, asked };
}

const NBSP = /[\u00a0\u202f]/g;
const plain = (html: string) => html.replace(NBSP, " ");

describe("who reads the usage", () => {
  it("tells a role that does not configure the integration, and reads nothing", () => {
    const { html, reads } = renderTab({ grants: [["integrations:read"], READS] });
    expect(html).toContain('role="note"');
    expect(html).not.toContain("integration-usage");
    expect(reads).toEqual([]);
  });

  it("does not ask for the unused access without agents:read", () => {
    const { asked } = renderTab({
      usage: USAGE,
      grants: [["integrations:read", "integrations:configure"], []],
    });
    expect(asked).toEqual(["/api/integrations/{packageId}/usage"]);
  });

  it("asks for the unused access in the summary alone, which shows it", () => {
    expect(renderTab({ usage: USAGE, view: "calls" }).asked).toEqual([
      "/api/integrations/{packageId}/usage",
    ]);
  });

  it("asks the organization's routes in « Tous les espaces », the space's in a space", () => {
    expect(renderTab({ spanning: true, usage: USAGE }).asked).toEqual([
      "/api/orgs/{orgId}/integrations/{scope}/{name}/usage",
      "/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access",
    ]);
    expect(renderTab({ usage: USAGE }).asked).toEqual([
      "/api/integrations/{packageId}/usage",
      "/api/integrations/{packageId}/unused-access",
    ]);
  });
});

describe("the usage in « Tous les espaces »", () => {
  const configuresStudioOnly: Case = {
    spanning: true,
    usage: USAGE,
    access: ACCESS,
    grants: [["integrations:read"], READS],
  };

  it("names the spaces left out, where the reader does not configure it", () => {
    const { html } = renderTab(configuresStudioOnly);
    const left = html.slice(html.indexOf("Espaces non comptés (votre rôle n’y permet pas"));
    expect(left.slice(0, left.indexOf("<dl"))).toContain("Atelier");
    expect(left.slice(0, left.indexOf("<dl"))).not.toContain("Studio");
    expect(renderTab({ ...configuresStudioOnly, grants: [READS, READS] }).html).not.toContain(
      "non comptés",
    );
    // A space without the integration is not left out of it.
    expect(renderTab({ ...configuresStudioOnly, placedIn: ["spc_b"] }).html).not.toContain(
      "non comptés",
    );
  });

  it("narrows to a space the integration was withdrawn from, whose calls are counted", () => {
    const withdrawn: Case = {
      spanning: true,
      usage: { ...USAGE, callers: [{ ...USAGE.callers[0]!, spaceId: "spc_b" }] },
      placedIn: ["spc_a"],
    };
    expect(renderTab(withdrawn).html).toContain("caller=%40acme%2Ftriage&amp;space=spc_b#usage");
  });

  it("adds no space to a row when a single one is counted", () => {
    const usage = { ...USAGE, callers: [{ ...USAGE.callers[0]!, spaceId: "spc_b" }] };
    const { html } = renderTab({ ...configuresStudioOnly, usage });
    expect(html).toContain("caller=%40acme%2Ftriage#usage");
    expect(html).not.toContain("space=");
  });

  it("asks for the unused access where the reader reads some agents, but does not count them", () => {
    const { html, asked } = renderTab({
      ...configuresStudioOnly,
      grants: [["integrations:read", "integrations:configure"], READS],
    });
    expect(asked).toHaveLength(2);
    expect(html).toContain("Accès sans appel depuis");
    expect(html).not.toContain("peuvent l’utiliser");
    expect(renderTab({ ...configuresStudioOnly, grants: [READS, READS] }).html).toContain(
      "3 agents peuvent l’utiliser",
    );
  });

  it("refuses only a reader who configures it in none of its spaces", () => {
    const { html, reads } = renderTab({
      spanning: true,
      grants: configuresStudioOnly.grants,
      placedIn: ["spc_a"],
    });
    expect(html).toContain('role="note"');
    expect(reads).toEqual([]);
  });

  it("gives an agent called from two spaces two rows, each naming its space", () => {
    const [triage] = USAGE.callers;
    const { html } = renderTab({
      spanning: true,
      usage: { ...USAGE, callers: [triage!, { ...triage!, spaceId: "spc_b", calls: 90 }] },
    });
    const table = html.slice(html.indexOf('aria-label="Qui appelle"'));
    const rows = table.slice(0, table.indexOf("</table>")).split("<tr").slice(2);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("Atelier");
    expect(rows[1]).toContain("Studio");
    // The calls of the row: this agent's, in this space.
    expect(rows[1]).toContain(
      'href="/o/acme/s/all/integrations/@acme/crm?view=calls&amp;caller=%40acme%2Ftriage&amp;space=spc_b#usage"',
    );
  });
});

describe("the figures", () => {
  it("compare the calls and the failure rate with the period before", () => {
    const html = plain(renderTab({ usage: USAGE, access: ACCESS }).html);
    expect(html).toContain("1 200");
    expect(html).toContain("+20 % par rapport à la période précédente");
    expect(html).toContain("2,5 %");
    expect(html).toContain("30 échecs · 3 % sur la période précédente");
    const none = renderTab({ usage: { ...USAGE, previous: { calls: 0, failed: 0 } } }).html;
    expect(none).toContain("Aucun sur la période précédente");
    expect(none).toContain(">30 échecs<");
  });

  it("state the agents that called and those that can as two facts", () => {
    const html = renderTab({ usage: USAGE, access: ACCESS }).html;
    expect(html).toContain("Agents appelants");
    expect(html).toContain("3 agents peuvent l’utiliser");
  });

  it("say how long nearly every call took, under the median", () => {
    const duration = formatDuration(4200);
    expect(renderTab({ usage: USAGE }).html).toContain(`des appels en moins de ${duration}<`);
    expect(renderTab({ usage: NO_CALL }).html).not.toContain("des appels en moins de");
  });

  it("lead to the calls they count, a zero nowhere", () => {
    const failures = "view=calls&amp;failed=true#usage";
    const html = renderTab({ usage: USAGE }).html;
    expect(html).toContain(failures);
    expect(html).toContain("view=calls&amp;day=2026-12-20#usage");
    const none = { ...USAGE, totals: { ...USAGE.totals, failed: 0 } };
    expect(renderTab({ usage: none }).html).not.toContain(failures);
  });

  it("claim no change when the journal does not cover the period before", () => {
    const html = renderTab({ usage: { ...USAGE, previous: null } }).html;
    expect(html).not.toContain("période précédente");
  });
});

describe("the callers and the tools", () => {
  it("lead to their calls, the callers no agent names by their origin", () => {
    const { html } = renderTab({ usage: USAGE, period: "7d" });
    const calls = "/integrations/@acme/crm?period=7d&amp;view=calls";
    for (const filter of [
      "caller=%40acme%2Ftriage",
      "caller=agent",
      "caller=chat",
      "tool=list_deals",
    ])
      expect(html).toContain(`${calls}&amp;${filter}#usage"`);
    expect(html).toContain(">Agents</span>");
    expect(html).toContain("Conversations");
    expect(html).toContain("Outils appelés");
  });

  it("say what the API left out", () => {
    const html = renderTab({ usage: { ...USAGE, callers_omitted: 12, tools_omitted: 1 } }).html;
    expect(html).toContain("et 12 autres");
    expect(html).toContain("et 1 autre<");
  });

  it("show the method and the host of an integration called over HTTP", () => {
    const http = { ...USAGE.tools[0]!, tool_name: null, method: "GET", host: "api.acme.test" };
    const { html } = renderTab({ usage: { ...USAGE, tools: [http] } });
    expect(html).toContain("Requêtes HTTP");
    expect(html).toContain("GET api.acme.test");
    expect(html).not.toContain("Outils appelés");
    // The calls have no filter for it.
    const table = html.slice(html.indexOf('aria-label="Requêtes HTTP"'));
    expect(table.slice(0, table.indexOf("</table>"))).not.toContain("<a ");
  });
});

describe("the access without a call", () => {
  it("dates each claim and keeps it to the space, never saying the access is unused", () => {
    const { html } = renderTab({ usage: USAGE, access: ACCESS });
    expect(html).toContain("Accès sans appel depuis le 23/09/2026");
    expect(html).toContain("Agents : aucun appel enregistré dans cet espace");
    expect(html).toContain("Outils autorisés : aucun appel enregistré dans cet espace");
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/digest"');
    expect(html).toContain("delete_deal");
    expect(html).not.toMatch(/jamais|inutilis/i);
  });

  it("points at the row's space across spaces", () => {
    const { html } = renderTab({ spanning: true, usage: USAGE, access: ACCESS });
    expect(html).toContain("Agents : aucun appel enregistré dans l’espace indiqué");
    expect(html).not.toContain("dans cet espace");
  });

  it("dates the version an agent is judged on, when it is published", () => {
    const { html } = renderTab({ usage: USAGE, access: ACCESS });
    expect(html).toContain("version du 20/12/2026");
    // Triage is judged on its draft.
    expect(html.split("version du").length).toBe(2);
  });

  it("is absent with nothing to say", () => {
    const access = { ...ACCESS, agents_without_call: [], agents_with_unused_tools: [] };
    expect(renderTab({ usage: USAGE, access }).html).not.toContain("Accès sans appel");
  });

  it("counts beside the lists the calls whose agent is no longer known", () => {
    const read = (unattributed_calls: number, access: Partial<UnusedAccess> = {}) =>
      plain(renderTab({ usage: USAGE, access: { ...ACCESS, unattributed_calls, ...access } }).html);
    expect(read(1200)).toContain(
      "1 200 appels viennent de runs supprimés : leur agent n’est plus connu.",
    );
    expect(read(1)).toContain("1 appel vient d’un run supprimé : son agent n’est plus connu.");
    expect(read(0)).not.toContain("supprimé");
    // With no list it weakens nothing.
    expect(read(12, { agents_without_call: [], agents_with_unused_tools: [] })).not.toContain(
      "supprimé",
    );
  });

  it("folds a long list", () => {
    const agents = Array.from({ length: 8 }, (_, i) => ({
      spaceId: "spc_a",
      agent_package_id: `@acme/a${i}`,
      name: `Agent ${i}`,
      version_created_at: null,
    }));
    const { html } = renderTab({
      usage: USAGE,
      access: { ...ACCESS, agents_without_call: agents },
    });
    expect(html).toContain("Agent 4");
    expect(html).not.toContain("Agent 5");
    expect(html).toContain("Afficher les 3 autres");
  });
});

describe("the period", () => {
  it("is thirty days unless the address says otherwise, its dates beside it", () => {
    expect(renderTab({ usage: USAGE }).html).toContain("Du 22 nov. au 21 déc.");
    expect(renderTab({ usage: USAGE, period: "7d" }).html).toContain("Du 15 déc. au 21 déc.");
  });

  it("says since when, where recording began inside it or less is kept", () => {
    // The usage's own: the unused access may date fewer spaces.
    const recent = { ...USAGE, calls_recorded_since: "2026-12-02T10:00:00.000Z" };
    expect(renderTab({ usage: recent, access: ACCESS }).html).toContain(
      "L’historique des appels commence le 02/12/2026.",
    );
    expect(renderTab({ usage: USAGE, access: ACCESS }).html).not.toContain("commence le");
    expect(renderTab({ usage: { ...recent, retention_days: 30 }, period: "90d" }).html).toContain(
      "Les appels sont conservés 30 jours : ceux comptés ici partent du 02/12/2026.",
    );
  });
});

describe("the states", () => {
  it("draws one empty state in place of the chart and the tables, the period kept", () => {
    const { html } = renderTab({ usage: NO_CALL });
    expect(html).toContain("Aucun appel enregistré du 22 nov. au 21 déc.");
    expect(html).toContain("L’historique des appels commence le 23/09/2026.");
    expect(html).toContain('aria-label="Période"');
    expect(html).not.toContain("Appels par jour");
    expect(html).not.toContain("Qui appelle");
    // Not known is a dash, never 0: the failure rate and the duration.
    expect(html.split("—").length - 1).toBe(2);
  });

  it("says the calls are not recorded, in either view, in place of zeros", () => {
    const usage = { ...NO_CALL, calls_recorded: false };
    const access = { ...ACCESS, calls_recorded: false };
    for (const view of ["summary", "calls"] as const) {
      const { html } = renderTab({ usage, access, view });
      expect(html).toContain("Les appels de cette intégration ne sont pas enregistrés");
      expect(html).not.toContain('aria-label="Période"');
      expect(html).not.toContain("Aucun appel");
      expect(html).not.toContain("Accès sans appel");
      expect(html).not.toContain("<dl");
      expect(html).not.toContain("<table");
    }
  });

  it("draws the failure, the period kept", () => {
    const { html } = renderTab({
      usageError: new ApiError("internal_error", "boom", 500),
    });
    expect(html).toContain(i18n.t("common:error.generic"));
    expect(html).toContain('aria-label="Période"');
    expect(html).not.toContain("Appels par jour");
  });

  it("keeps the figures on screen when a later read of them fails", () => {
    const { html } = renderTab({
      usage: USAGE,
      usageError: new ApiError("internal_error", "boom", 500),
    });
    expect(html).toContain("Appels par jour");
    expect(html).not.toContain(i18n.t("common:error.generic"));
  });

  it("waits in the tab's final shape", () => {
    const { html } = renderTab({});
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Appels par jour");
    expect(html).toContain("Qui appelle");
  });

  it("says the integration is off in the space, over the calls it made", () => {
    const { html } = renderTab({ usage: USAGE, active: false });
    expect(html).toContain("n’est pas activée dans cet espace");
    expect(html).toContain("Appels par jour");
    expect(renderTab({ usage: USAGE, active: false, spanning: true }).html).not.toContain(
      "n’est pas activée",
    );
  });
});
