// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces » over the working space: the switcher names it, the list pages and the
 * dashboard ask the org routes (which list every space the reader reaches) and nothing of the
 * working space's lists, one row per placement naming its space and linking into it, and the gate
 * opens a list another space admits. Nothing is hidden there: a row acts in its own space,
 * by that space's grants, and an action naming no space is offered where some space grants it.
 * In one space, nothing changes.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { reporter } from "../../test/agent-detail.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { paginatedRunsKeys } from "../../lib/query-keys.ts";
import type { StudioRest } from "../../lib/addresses.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { render } = await import("../../test/render.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { RunsPage } = await import("../runs-page.tsx");
const { SchedulesListPage } = await import("../schedules-list.tsx");
const { RouteGate } = await import("../../components/route-gate.tsx");
const { OrgSwitcher } = await import("../../components/org-switcher.tsx");
const { memberSpaceClient, renderInSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { DashboardPage } = await import("../dashboard.tsx");
const { PackageIndexPage } = await import("../package-index.tsx");
const { IntegrationsPage } = await import("../integrations-page.tsx");
const { FilesPage } = await import("../files.tsx");
const { fileFixture } = await import("../../test/render.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { WorkingSpaceName } = await import("../../components/space-name.tsx");
const { RunAgentButton } = await import("../../components/run-agent-button.tsx");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { useRuns } = await import("../../hooks/use-paginated-runs.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const space = (id: string, permissions: string[]) => ({
  id,
  object: "space",
  access: "member",
  permissions,
  shows_studio: true,
  personal: false,
  isDefault: id === "spc_a",
  name: id === "spc_a" ? "Studio" : id,
  role: null,
});
// The working space writes schedules and packages but reads no run; another space reads runs.
const SPACES = [
  space("spc_a", [
    "schedules:read",
    "schedules:write",
    "files:read",
    "agents:read",
    "agents:write",
    "agents:run",
    "agents:configure",
    "skills:read",
    "skills:write",
    "integrations:read",
    "integrations:write",
    "integrations:install",
  ]),
  space("spc_b", ["runs:read", "schedules:read", "files:read", "agents:read", "skills:read"]),
];

/** The agent, active in `space_ids`: the org route's one row naming both spaces. */
const agent = (space_ids: string[]) => ({
  id: "@acme/reporter",
  space_ids,
  home_space_id: "spc_a",
  source: "local" as const,
  version: "1.0.0",
  description: "Rapporte",
  scope: "@acme",
  icon: null,
  color: null,
  display_name: "Rapporteur",
  keywords: [],
  dependencies: { integrations: {} },
  integrations: [],
  running_runs: 0,
  unread_count: 0,
  published: true,
  type: "agent" as const,
  forked_from: null,
});
const AGENTS = [agent(["spc_a", "spc_b"])];

const packageRow = (space_ids: string[], extra: Record<string, unknown> = {}) => ({
  id: "@acme/crm",
  space_ids,
  source: "local" as const,
  name: "CRM",
  description: null,
  icon: null,
  keywords: [],
  version: "1.0.0",
  scope: null,
  forked_from: null,
  created_by: null,
  created_by_name: null,
  createdAt: "2026-09-05T10:00:00Z",
  updatedAt: "2026-09-05T10:00:00Z",
  used_by_agents: 0,
  auto_installed: false,
  home_space_id: "spc_a",
  home_writable: true,
  home_deletable: true,
  home_shareable: true,
  ...extra,
});

function renderIn(
  overview: boolean,
  node: React.ReactElement,
  url = "/",
  seed: (queryClient: QueryClient) => void = () => {},
  spaces: readonly ReturnType<typeof space>[] = SPACES,
  /** The space picked on the page (« Tous les espaces »' split buttons); none: its default. */
  picked: string | null = "spc_a",
  /** Whether `node` sits in a page naming spc_a its read space (a package's); lists do not. */
  readSpace = false,
) {
  const queryClient = memberSpaceClient(spaces);
  seed(queryClient);
  // `url` is the page's rest in the Studio ("/" is the dashboard); the space segment is `all`.
  const [path = "", search = ""] = url.split(/(?=\?)/);
  const rest = (path.replace(/^\//, "") || "dashboard") as StudioRest;
  const pathname = `/o/acme/s/${overview ? "all" : "spc_a"}/${rest}`;
  const html = renderInSpace(<SidebarProvider>{node}</SidebarProvider>, {
    spanning: overview,
    // Lists, the dashboard and the shell read in no page space.
    readSpace,
    queryClient,
    rest,
    search,
    pageSpace: picked ? { pathname, spaceId: picked } : undefined,
  });
  /** The list queries allowed to send a request. */
  const asked = (root: string) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: [root] })
      .filter((query) => (query.options as { enabled?: unknown }).enabled !== false)
      .map((query) => query.queryKey);
  return { html, asked };
}

describe("the switcher", () => {
  it("names the organization and the space, or « Tous les espaces », in its accessible name", () => {
    expect(renderIn(true, <OrgSwitcher />).html).toContain(
      "aria-label=\"Changer d'organisation ou d'espace (actuel : Acme, Tous les espaces)\"",
    );
    expect(renderIn(false, <OrgSwitcher />).html).toContain(
      "aria-label=\"Changer d'organisation ou d'espace (actuel : Acme, Studio)\"",
    );
  });

  it("names « Tous les espaces » where it names the working space", () => {
    expect(renderIn(true, <OrgSwitcher />).html).toContain('title="Tous les espaces"');
    expect(renderIn(false, <OrgSwitcher />).html).toContain('title="Studio"');
  });

  it("names the chosen mode before the spaces answer, and waits for them to name a space", () => {
    const pending = (overview: boolean) => {
      const queryClient = new QueryClient();
      queryClient.setQueryData(
        ["orgs"],
        [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: [] }],
      );
      return renderInSpace(
        <SidebarProvider>
          <OrgSwitcher />
        </SidebarProvider>,
        { spanning: overview, queryClient, readSpace: false },
      );
    };
    expect(pending(true)).toContain('title="Tous les espaces"');
    expect(pending(true)).toContain("(actuel : Acme, Tous les espaces)");
    expect(pending(false)).not.toContain("Tous les espaces");
    expect(pending(false)).toContain("(actuel : Acme)");
  });
});

describe("a list page across spaces", () => {
  it("asks the org route, its unread count included, and no list of the working space", () => {
    const { asked } = renderIn(true, <RunsPage />, "/runs");
    const scopes = asked("paginated-runs").map((key) => key.slice(1, 3));
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.every(([org, scope]) => org === "org_1" && scope === "across-spaces")).toBe(true);
  });

  it("offers « Tout marquer comme lu », as in one space", () => {
    expect(renderIn(true, <RunsPage />, "/runs").html).toContain("data-page-actions-trigger");
    expect(renderIn(false, <RunsPage />, "/runs").html).toContain("data-page-actions-trigger");
  });

  it("offers the creation a space grants, the list asking every space", () => {
    const { html, asked } = renderIn(true, <SchedulesListPage />, "/schedules");
    expect(html).toContain('data-page-action="create"');
    expect(asked("schedules")).toEqual([["schedules", "org_1", "across-spaces"]]);
  });

  it("offers no creation where no space grants it", () => {
    const readers = SPACES.map((s) => ({
      ...s,
      permissions: s.permissions.filter((p) => p !== "schedules:write"),
    }));
    const { html } = renderIn(true, <SchedulesListPage />, "/schedules", () => {}, readers);
    expect(html).not.toContain('data-page-action="create"');
  });

  it("says the schedules are empty across the spaces, offering the creation", () => {
    const empty = (overview: boolean) =>
      renderIn(overview, <SchedulesListPage />, "/schedules", (qc) =>
        qc.setQueryData(
          overview ? ["schedules", "org_1", "across-spaces"] : ["schedules", "org_1", "spc_a"],
          [],
        ),
      ).html;
    expect(empty(true)).toContain("Aucune planification dans vos espaces.");
    expect(empty(true)).toContain("Nouvelle planification");
    expect(empty(false)).toContain("Nouvelle planification");
  });

  it("creates in the page's space, the picker beside it, greyed where it writes no schedule", () => {
    const creation = (picked: string) => {
      const { html } = renderIn(
        true,
        <SchedulesListPage />,
        "/schedules",
        (qc) => qc.setQueryData(["schedules", "org_1", "across-spaces"], []),
        SPACES,
        picked,
      );
      // The empty state's button, as the page's own entry draws it.
      const at = html.indexOf("Nouvelle planification");
      return { html, button: html.slice(html.lastIndexOf("<button", at), at) };
    };
    // Only spc_a writes schedules: it creates there, and the picker names that space.
    const here = creation("spc_a");
    expect(here.button).not.toContain('disabled=""');
    expect(here.html).toContain('aria-label="Espace : Studio"');
    expect(creation("spc_b").button).toContain('disabled=""');
  });
});

describe("the space a screen acts in", () => {
  it("is named across spaces, the working space's own name; nothing in one space", () => {
    // Named by the page it sits in (a package's, a resource's): it reads in spc_a.
    const named = (overview: boolean) =>
      renderIn(overview, <WorkingSpaceName />, "/", () => {}, SPACES, "spc_a", true).html;
    expect(named(true)).toContain('title="Studio">Studio</span>');
    expect(named(false)).not.toContain("Studio");
    // On a list, under « Tous les espaces », no page names a space: nothing to name.
    expect(renderIn(true, <WorkingSpaceName />).html).not.toContain("Studio");
  });
});

describe("the agent index across spaces", () => {
  const seed = (queryClient: QueryClient) =>
    queryClient.setQueryData(["agents", "org_1", "across-spaces"], AGENTS);

  /** The table's body rows. */
  const rowsOf = (html: string) => html.split("<tr").slice(2);

  it("asks the org route only, and draws an agent of two spaces once, naming both", () => {
    const { html, asked } = renderIn(true, <PackageIndexPage type="agent" />, "/agents", seed);
    expect(asked("agents")).toEqual([["agents", "org_1", "across-spaces"]]);
    expect(rowsOf(html)).toHaveLength(1);
    // The row opens in its first space, the working one here.
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/reporter"');
    // The « Espace » column names the home and counts the other, named in the badge's label.
    expect(html).toContain(">Espace<");
    expect(html).toMatch(/title="Studio">Studio<\/span>.*aria-label="Actif aussi dans spc_b"/);
    expect(html).toContain("1 élément");
  });

  it("offers a row's run in the page's space, where it grants it and the row is active", () => {
    const run = (spaces: typeof SPACES, picked: string) =>
      /aria-label="Lancer"/.test(
        renderIn(true, <PackageIndexPage type="agent" />, "/agents", seed, spaces, picked).html,
      );
    const without = (space: (typeof SPACES)[number]) => ({
      ...space,
      permissions: space.permissions.filter((p) => p !== "agents:run"),
    });
    const swapped = [
      without(SPACES[0]!),
      { ...SPACES[1]!, permissions: [...SPACES[1]!.permissions, "agents:run"] },
    ];
    // spc_a grants `agents:run`, spc_b does not.
    expect(run(SPACES, "spc_a")).toBe(true);
    expect(run(SPACES, "spc_b")).toBe(false);
    // The run follows the page's space, not the working one.
    expect(run(swapped, "spc_b")).toBe(true);
    expect(run(swapped, "spc_a")).toBe(false);
    expect(run([without(SPACES[0]!), SPACES[1]!], "spc_a")).toBe(false);
  });

  it("runs a row in one click, in the page's space when the row is active there", () => {
    const runner = (id: string) => space(id, ["agents:read", "agents:run"]);
    const runButton = (spaceIds: string[], picked: string) => {
      const { html } = renderIn(
        true,
        <PackageIndexPage type="agent" />,
        "/agents",
        (qc) => qc.setQueryData(["agents", "org_1", "across-spaces"], [agent(spaceIds)]),
        [SPACES[0]!, runner("spc_b"), runner("spc_c")],
        picked,
      );
      const at = html.indexOf('aria-label="Lancer"');
      return at < 0 ? null : html.slice(html.lastIndexOf("<button", at), html.indexOf(">", at));
    };
    const here = runButton(["spc_b", "spc_c"], "spc_c");
    expect(here).not.toBeNull();
    expect(here).not.toContain('aria-haspopup="menu"');
    // The row is not active in the page's space: no run to offer there.
    expect(runButton(["spc_b", "spc_c"], "spc_a")).toBeNull();
  });

  it("offers no write while the space listing has not answered: it appears once, never flips", () => {
    const { html } = renderIn(true, <PackageIndexPage type="agent" />, "/agents", (qc) => {
      qc.removeQueries({ queryKey: ["get", "/api/spaces"] });
      qc.setQueryData(["agents", "org_1", "spc_a"], [agent(["spc_a"])]);
    });
    expect(html).not.toContain("data-page-actions-trigger");
    expect(html).not.toContain('aria-label="Lancer');
  });

  it("offers the creation, import and catalogue a space grants", () => {
    const { html } = renderIn(true, <PackageIndexPage type="agent" />, "/agents", seed);
    expect(html).toContain("data-page-actions-trigger");
  });

  it("names no space in one space", () => {
    const { html } = renderIn(false, <PackageIndexPage type="agent" />, "/agents");
    expect(html).toContain("data-page-actions-trigger");
    expect(html).not.toContain(">Espace<");
  });

  it("says the list is empty across the spaces, offering the creation", () => {
    const { html } = renderIn(true, <PackageIndexPage type="agent" />, "/agents", (qc) =>
      qc.setQueryData(["agents", "org_1", "across-spaces"], []),
    );
    expect(html).toContain("Aucun agent actif dans vos espaces.");
    expect(html).toContain("Nouvel agent");
  });
});

describe("the skill index across spaces", () => {
  it("asks the org route of its type and draws a skill of two spaces once", () => {
    const { html, asked } = renderIn(true, <PackageIndexPage type="skill" />, "/skills", (qc) => {
      qc.setQueryData(
        ["packages", "skills", "org_1", "across-spaces"],
        [packageRow(["spc_a", "spc_b"])],
      );
      // The sheet opens for the reader (`useSheetOpens`): `spaces:read` in the organization's
      // own set (no space is selected), and the library lists it.
      qc.setQueryData(
        ["orgs"],
        [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: ["spaces:read"] }],
      );
      qc.setQueryData(["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }], {
        spaces: [],
        packages: { agent: [], skill: [libraryItem({ id: "@acme/crm" })], integration: [] },
      });
    });
    expect(asked("packages")).toEqual([["packages", "skills", "org_1", "across-spaces"]]);
    // A skill has no Studio page: its row opens its sheet, which names no space.
    expect(html).toContain('href="/o/acme/packages/@acme/crm"');
    expect(html).toContain("1 élément");
    expect(html).toContain("data-page-actions-trigger");
  });
});

describe("the integration index across spaces", () => {
  const seed = (queryClient: QueryClient) => {
    queryClient.setQueryData(
      ["packages", "integrations", "org_1", "across-spaces"],
      [
        packageRow(["spc_a", "spc_b"], {
          source_kind: "remote",
          server: null,
          authenticated: true,
        }),
      ],
    );
    // The caller's connections: one org-scoped, one in the second space only.
    queryClient.setQueryData(["get", "/api/me/connections", {}], {
      object: "list",
      data: [
        {
          source_id: "@acme/crm",
          connections: [
            { org: { id: "org_1" }, space: null },
            { org: { id: "org_1" }, space: { id: "spc_b" } },
          ],
        },
      ],
    });
  };

  it("draws an integration of two spaces once, naming both and counting each connection once", () => {
    const { html, asked } = renderIn(true, <IntegrationsPage />, "/integrations", seed);
    expect(asked("packages")).toEqual([["packages", "integrations", "org_1", "across-spaces"]]);
    expect(html).toContain('href="/o/acme/s/all/integrations/@acme/crm"');
    // The org-scoped connection reaches both spaces and counts once.
    expect(html).toMatch(
      /title="Studio">Studio<\/span>.*aria-label="Actif aussi dans spc_b".*?<span aria-hidden="true">·<\/span>.*?2 connexions/,
    );
    expect(html).toContain("data-page-actions-trigger");
  });

  it("counts integrations, not the spaces they are active in", () => {
    const { html } = renderIn(true, <IntegrationsPage />, "/integrations", seed);
    expect(html).toContain("1 intégration");
    expect(html).not.toContain("2 intégrations");
  });

  it("says the list is empty across the spaces, offering the creation", () => {
    const empty = (overview: boolean) =>
      renderIn(overview, <IntegrationsPage />, "/integrations", (qc) =>
        qc.setQueryData(
          overview
            ? ["packages", "integrations", "org_1", "across-spaces"]
            : ["packages", "integrations", "org_1", "spc_a"],
          [],
        ),
      ).html;
    expect(empty(true)).toContain("Aucune intégration active dans vos espaces.");
    expect(empty(true)).toContain("Nouvelle intégration");
    expect(empty(false)).toContain("Aucune intégration active dans cet espace.");
    expect(empty(false)).toContain("Nouvelle intégration");
  });
});

describe("the files gallery across spaces", () => {
  // Each file names only its run in the « … » menu: a row has a menu exactly when its run link shows.
  const file = (name: string, spaceId: string) =>
    fileFixture({
      name,
      spaceId,
      runId: `run_${name}`,
      capabilities: {
        visible: true,
        metadata: true,
        download: false,
        preview: false,
        keep: false,
        delete: false,
      },
    });
  const seed = (queryClient: QueryClient) =>
    queryClient.setQueryData(
      [
        "get",
        "/api/orgs/{orgId}/files",
        "paged",
        {
          params: {
            path: { orgId: "org_1" },
            query: { purpose: undefined, q: undefined, limit: 25 },
          },
        },
      ],
      {
        pages: [
          { object: "list", hasMore: false, data: [file("here", "spc_a"), file("there", "spc_b")] },
        ],
        pageParams: [undefined],
      },
    );

  it("offers each row the keep and delete its own space grants", () => {
    const writable = (name: string, spaceId: string, granted: boolean) =>
      fileFixture({
        name,
        spaceId,
        expiresAt: "2026-12-01T00:00:00.000Z",
        capabilities: {
          visible: true,
          metadata: true,
          download: false,
          preview: false,
          keep: granted,
          delete: granted,
        },
      });
    const { html } = renderIn(true, <FilesPage />, "/files", (queryClient) =>
      queryClient.setQueryData(
        [
          "get",
          "/api/orgs/{orgId}/files",
          "paged",
          {
            params: {
              path: { orgId: "org_1" },
              query: { purpose: undefined, q: undefined, limit: 25 },
            },
          },
        ],
        {
          pages: [
            {
              object: "list",
              hasMore: false,
              data: [writable("here", "spc_a", false), writable("there", "spc_b", true)],
            },
          ],
          pageParams: [undefined],
        },
      ),
    );
    // Keep and delete are the rows' only deeds: a row has a menu exactly when its space grants them.
    expect(html).toContain("Plus d'actions pour there");
    expect(html).not.toContain("Plus d'actions pour here");
  });

  it("links a file to its run where the file's space reads runs, not the working space", () => {
    const { html } = renderIn(true, <FilesPage />, "/files", seed);
    expect(html).toContain("Plus d'actions pour there");
    // The working space reads no run.
    expect(html).not.toContain("Plus d'actions pour here");
  });
});

describe("the dashboard across spaces", () => {
  const seed = (queryClient: QueryClient) => {
    queryClient.setQueryData(["agents", "org_1", "across-spaces"], AGENTS);
    queryClient.setQueryData(
      paginatedRunsKeys.list(
        "org_1",
        "across-spaces",
        "/runs",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        15,
      ),
      {
        pages: [
          {
            object: "list",
            hasMore: false,
            data: [
              makeRun({ id: "run_b", spaceId: "spc_b", packageId: "@acme/reporter" }),
              makeRun({ id: "run_a", spaceId: "spc_a", packageId: "@acme/reporter" }),
            ],
            total: 2,
          },
        ],
        pageParams: [undefined],
      },
    );
    queryClient.setQueryData(["schedules", "org_1", "across-spaces"], []);
  };

  it("requests the recent runs and filtered active count across the organization", () => {
    const { asked } = renderIn(true, <DashboardPage />, "/", seed);
    expect(asked("agents")).toEqual([["agents", "org_1", "across-spaces"]]);
    expect(asked("schedules")).toEqual([["schedules", "org_1", "across-spaces"]]);
    expect(asked("paginated-runs")).toMatchObject([
      [
        "paginated-runs",
        "org_1",
        "across-spaces",
        { endpoint: "/runs", status: undefined, limit: 15 },
      ],
      [
        "paginated-runs",
        "org_1",
        "across-spaces",
        { endpoint: "/runs", status: "running", limit: 1 },
      ],
    ]);
  });

  it("draws an agent of two spaces once, and each run linking into its space", () => {
    const { html } = renderIn(true, <DashboardPage />, "/", seed);
    // The agent's page accepts « Tous les espaces »: it derives its read space from the agent.
    expect(html.match(/href="\/o\/acme\/s\/[^/"]+\/agents\/@acme\/reporter"/g)).toEqual([
      'href="/o/acme/s/all/agents/@acme/reporter"',
    ]);
    // A run is a resource page: it stays under « Tous les espaces », which finds its space.
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/reporter/runs/run_b"');
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/reporter/runs/run_a"');
  });

  it("draws no page space picker; a card's run names its own space", () => {
    const runOf = (html: string) => html.match(/<button[^>]*aria-label="Lancer"[^>]*>/g) ?? [];
    // No space picked on the page: the card's run acts in the one space granting `agents:run`.
    const { html } = renderIn(true, <DashboardPage />, "/", seed, SPACES, null);
    expect(html).toContain('data-page-action="ask-ai"');
    expect(html).not.toContain('data-testid="page-space-picker"');
    expect(runOf(html)).toHaveLength(1);
    expect(runOf(html)[0]).not.toContain("aria-haspopup");
    // Two spaces run the agent: the button opens the menu of them.
    const both = [SPACES[0]!, space("spc_b", ["runs:read", "agents:read", "agents:run"])];
    const asked = runOf(renderIn(true, <DashboardPage />, "/", seed, both, null).html);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('aria-haspopup="menu"');
    // None does: no run.
    const none = [SPACES[1]!];
    expect(runOf(renderIn(true, <DashboardPage />, "/", seed, none, null).html)).toHaveLength(0);
    // In one space, a working space that reads runs offers the assistant and the agent's run.
    const here = renderIn(
      false,
      <DashboardPage />,
      "/",
      (queryClient) => {
        queryClient.setQueryData(["agents", "org_1", "spc_a"], [agent(["spc_a"])]);
        queryClient.setQueryData(["schedules", "org_1", "spc_a"], []);
        queryClient.setQueryData(
          paginatedRunsKeys.list(
            "org_1",
            "spc_a",
            "/runs",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            15,
          ),
          {
            pages: [{ object: "list", hasMore: false, data: [], total: 0 }],
            pageParams: [undefined],
          },
        );
      },
      [space("spc_a", [...SPACES[0]!.permissions, "runs:read"]), SPACES[1]!],
    ).html;
    expect(here).toContain('data-page-action="ask-ai"');
    expect(here).toContain('aria-label="Lancer"');
  });

  it("counts an agent once, though it runs in two spaces", () => {
    const { html } = renderIn(true, <DashboardPage />, "/", seed);
    expect(html).toMatch(/Agents disponibles<\/span><div><p[^>]*>1<\/p>/);
  });

  it("offers the assistant while the space listing has not answered, as once it has", () => {
    // The organization unresolved, so no listing: whether the page spans spaces is not known yet,
    // and nothing waits on it.
    expect(render(<DashboardPage />, { initialEntries: ["/o/acme/s/all/dashboard"] })).toContain(
      'data-page-action="ask-ai"',
    );
  });
});

describe("the gate", () => {
  const gate = (
    <RouteGate path="/o/:org/s/:space/runs" pending={<p>attente</p>}>
      <p>ouvert</p>
    </RouteGate>
  );

  it("opens a list another space admits, across spaces", () => {
    expect(renderIn(true, gate, "/runs").html).toContain("ouvert");
  });

  it("judges it by the working space in one space", () => {
    expect(renderIn(false, gate, "/runs").html).not.toContain("ouvert");
  });
});

describe("an agent's page", () => {
  const runner = (id: string) => space(id, ["agents:read", "agents:run", "runs:read"]);
  const reader = (id: string) => space(id, ["agents:read", "runs:read"]);
  const detail = (space_ids: string[]) =>
    reporter({ active: true, home_space_id: "spc_a", space_ids, read_space_ids: space_ids });

  /** The page's « Lancer »: its opening tag (`null` when absent), and the page around it. */
  const runButton = (overview: boolean, spaceIds: string[], spaces: ReturnType<typeof space>[]) => {
    const { html } = renderIn(
      overview,
      <RunAgentButton
        packageId="@acme/reporter"
        detail={detail(spaceIds)}
        spaceIds={spaceIds}
        picker
        showLabel
      />,
      "/agents/@acme/reporter",
      // The page holds the detail the picker's spaces wait for.
      (qc) =>
        qc.setQueryData(
          packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, "@acme/reporter")
            .queryKey,
          detail(spaceIds),
        ),
      spaces,
      "spc_a",
      // The agent's page reads in spc_a.
      true,
    );
    const at = html.search(/>Lancer</);
    const button =
      at < 0
        ? null
        : html.slice(
            html.lastIndexOf("<button", at),
            html.indexOf(">", html.lastIndexOf("<button", at)),
          );
    return { html, button };
  };

  it("draws the page space picker beside « Lancer » across spaces only", () => {
    const spaces = [runner("spc_a"), runner("spc_b")];
    const inMode = runButton(true, ["spc_a", "spc_b"], spaces);
    expect(inMode.button).toContain('title="Lancer"');
    expect(inMode.html).toContain('data-testid="page-space-picker"');
    const here = runButton(false, ["spc_a", "spc_b"], spaces);
    expect(here.button).toContain('title="Lancer"');
    expect(here.html).not.toContain('data-testid="page-space-picker"');
  });

  it("offers no run where none of its spaces runs it", () => {
    expect(
      runButton(true, ["spc_a", "spc_b"], [reader("spc_a"), reader("spc_b")]).button,
    ).toBeNull();
  });

  it("lists the agent's runs of every space spanning spaces, its own space's in one space", () => {
    function Probe() {
      useRuns({ packageId: "@acme/reporter", spanning: true });
      useRuns({ packageId: "@acme/reporter" });
      return null;
    }
    // The agent's page reads in spc_a.
    const { asked } = renderIn(
      true,
      <Probe />,
      "/agents/@acme/reporter",
      () => {},
      [runner("spc_a"), runner("spc_b")],
      "spc_a",
      true,
    );
    expect(asked("paginated-runs")).toMatchObject([
      ["paginated-runs", "org_1", "across-spaces", { endpoint: "/agents/@acme/reporter/runs" }],
      ["paginated-runs", "org_1", "spc_a", { endpoint: "/agents/@acme/reporter/runs" }],
    ]);
  });
});
