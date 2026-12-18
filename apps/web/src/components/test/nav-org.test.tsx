// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import type { components } from "../../api/client.ts";
import type { StudioRest } from "../../lib/addresses.ts";
import { NavOrg } from "../nav-org.tsx";
import {
  useAllSpacesSettingsMenu,
  useWorkingSpaceSettingsPages,
} from "../../hooks/use-space-settings-pages.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: { webhooks: true }, trustedOrigins: [] },
  location: { pathname: "/" },
});

await i18nReady;
await i18n.changeLanguage("fr");

function navFor(
  permissions: string[],
  spaces: ReturnType<typeof testSpace>[] = [testSpace("spc_a", permissions)],
  overview = false,
  rest: StudioRest = "dashboard",
  onClient: (queryClient: QueryClient) => void = () => {},
): string {
  // The working space grants `permissions` unless the test lists its own.
  const queryClient = memberSpaceClient(spaces);
  onClient(queryClient);
  const org: components["schemas"]["Organization"] = {
    id: "org_1",
    name: "Nav",
    slug: "nav",
    icon: null,
    color: null,
    role: "owner",
    deleting_at: null,
    // Synthetic: the set stands for a space's.
    permissions,
    createdAt: "2026-09-05T00:00:00Z",
  };
  queryClient.setQueryData(["orgs"], [org]);
  return renderInSpace(
    <SidebarProvider>
      <NavOrg />
    </SidebarProvider>,
    {
      spanning: overview,
      // The sidebar sits in no page space.
      readSpace: false,
      spaceId: spaces[0]?.id ?? null,
      queryClient,
      rest,
    },
  );
}

describe("the main navigation", () => {
  it("draws no Construire heading over a role that reaches none of its entries", () => {
    const html = navFor(["runs:read", "files:read"]);
    expect(html).toContain("<span>Runs</span>");
    expect(html).not.toContain("Construire");
  });

  it("ends Construire with Planifications, after Intégrations, and keeps Activité for what happened", () => {
    const html = navFor([
      "agents:read",
      "skills:read",
      "integrations:read",
      "schedules:read",
      "files:read",
      "runs:read",
    ]);
    const at = (label: string) => html.indexOf(`<span>${label}</span>`);
    const order = [
      "Activité",
      "Fichiers",
      "Runs",
      "Construire",
      "Agents",
      "Skills",
      "Intégrations",
      "Planifications",
    ].map((label) =>
      label === "Activité" || label === "Construire" ? html.indexOf(label) : at(label),
    );
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("the navigation while the permissions load", () => {
  it("holds the place of its three groups, the space's settings included", () => {
    // The space listing has not answered.
    const queryClient = new QueryClient();
    queryClient.setQueryData(["orgs"], [{ id: "org_1", slug: "acme", role: "member" }]);
    const html = renderInSpace(
      <SidebarProvider>
        <NavOrg />
      </SidebarProvider>,
      { spanning: false, readSpace: false, spaceId: "spc_a", queryClient },
    );
    expect(html.match(/data-sidebar="group"/g)).toHaveLength(3);
    expect(html).not.toContain('data-sidebar="group-label"');
  });
});

describe("the navigation in « Tous les espaces »", () => {
  // The working space reads no run; another one does.
  const spaces = [
    testSpace("spc_a", ["agents:read", "skills:read", "files:read"]),
    testSpace("spc_b", ["runs:read", "schedules:read"]),
  ];
  const working = ["agents:read", "skills:read", "files:read"];

  it("shows the dashboard and every list some space admits, whatever the working space reads", () => {
    const html = navFor(working, spaces, true);
    for (const label of ["Dashboard", "Fichiers", "Runs", "Agents", "Skills", "Planifications"]) {
      expect(html).toContain(`<span>${label}</span>`);
    }
    // No space reads integrations.
    expect(html).not.toContain("<span>Intégrations</span>");
  });

  it("leaves the navigation of the working space as it was in one space", () => {
    const html = navFor(working, spaces, false);
    expect(html).toContain("<span>Agents</span>");
    expect(html).toContain("<span>Dashboard</span>");
    expect(html).not.toContain("<span>Runs</span>");
  });

  it("marks the entry a run's detail sits under, as in one space", () => {
    const html = navFor(working, spaces, true, "agents/@acme/reporter/runs/run_1");
    const active = [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);
    expect(active).toHaveLength(1);
    expect(active[0]).toContain('href="/o/acme/s/all/agents"');
  });

  it("asks one definition of a run in flight in both modes: the runs queued or running", () => {
    // In one space the working space must read runs for the Runs entry to show at all.
    const asked = (overview: boolean) => {
      let queryClient: QueryClient | undefined;
      const listed = overview
        ? spaces
        : [testSpace("spc_a", [...working, "runs:read"]), spaces[1]!];
      navFor(working, listed, overview, "dashboard", (qc) => {
        queryClient = qc;
      });
      return queryClient!
        .getQueryCache()
        .findAll()
        .filter((query) => (query.options as { enabled?: unknown }).enabled !== false)
        .map((query) => query.queryKey);
    };
    for (const overview of [true, false]) {
      const keys = asked(overview);
      expect(keys.map((key) => key[0])).not.toContain("agents");
      const runs = keys.filter((key) => key[0] === "paginated-runs");
      expect(runs.length).toBeGreaterThan(0);
      expect(JSON.stringify(runs)).toContain("pending,running");
    }
  });
});

describe("the space's settings entry", () => {
  const ADMIN = [
    "space-settings:write",
    "space-members:read",
    "api-keys:read",
    "webhooks:read",
    "end-users:read",
  ];
  // The link reads « Réglages » under its group « Espace », named in full for who does not see it.
  const ENTRY = `aria-label="Réglages de l'espace"`;
  const activeLinks = (html: string) =>
    [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);

  it("sits in a group « Espace » after Construire, headed as the others", () => {
    const html = navFor([...ADMIN, "agents:read"]);
    const entry = html.indexOf(ENTRY);
    const heading = html.lastIndexOf('data-sidebar="group-label"', entry);
    expect(heading).toBeGreaterThan(html.indexOf("<span>Agents</span>"));
    expect(html.slice(heading, entry)).toMatch(/^[^>]*>Espace<\/div>/);
    const link = html.slice(entry, html.indexOf("</a>", entry));
    expect(link).toContain("<span>Réglages</span>");
    // Its pages sit under its « ⋯ », not in the sidebar.
    expect(html).not.toContain("<span>Webhooks</span>");
    expect(html).toContain('href="/o/acme/s/spc_a/settings"');
  });

  it("opens its pages from a « ⋯ » revealed under a mouse, always there on touch", () => {
    const html = navFor(ADMIN);
    const action =
      html.match(/<button[^>]*aria-label="Pages des réglages de l'espace"[^>]*>/)?.[0] ?? "";
    expect(action).toContain('aria-haspopup="menu"');
    expect(action).toContain('data-sidebar="menu-action"');
    expect(action).toContain("desktop-pointer:opacity-0");
    expect(action).not.toMatch(/(?<![:\w-])md:opacity-0/);
  });

  it("is present while the caller reaches one page of the space's settings, absent otherwise", () => {
    expect(navFor(["webhooks:read"])).toContain(ENTRY);
    // Webhooks is the one page a personal space keeps.
    expect(navFor(ADMIN, [{ ...testSpace("spc_a", ADMIN), personal: true }])).toContain(ENTRY);
    expect(navFor(["agents:read"])).not.toContain(ENTRY);
    // Its heading goes with it: it would head nothing.
    expect(navFor(["agents:read"])).not.toContain(">Espace</div>");
    expect(navFor(["agents:read"])).not.toContain("Pages des réglages");
  });

  it("is active on every page of the space's settings, a webhook's included", () => {
    for (const rest of ["settings/general", "settings/webhooks/wh_1", "settings/end-users/sso"]) {
      const active = activeLinks(navFor(ADMIN, undefined, false, rest as StudioRest));
      expect({ rest, active: active.length }).toEqual({ rest, active: 1 });
      expect(active[0]).toContain('href="/o/acme/s/spc_a/settings"');
      expect(active[0]).toContain('aria-current="page"');
    }
    expect(activeLinks(navFor(ADMIN, undefined, false, "dashboard"))[0]).not.toContain("/settings");
  });
});

/** What a hook of the entry answers, rendered as JSON where the sidebar stands. */
function probe(
  read: () => unknown,
  spaces: ReturnType<typeof testSpace>[],
  {
    overview = false,
    rest = "dashboard",
    orgPermissions = [],
  }: { overview?: boolean; rest?: StudioRest; orgPermissions?: string[] } = {},
): unknown {
  function Probe() {
    return <pre>{JSON.stringify(read())}</pre>;
  }
  const queryClient = memberSpaceClient(spaces);
  queryClient.setQueryData(
    ["orgs"],
    [{ id: "org_1", name: "Nav", slug: "acme", role: "member", permissions: orgPermissions }],
  );
  const html = renderInSpace(<Probe />, {
    spanning: overview,
    readSpace: false,
    spaceId: spaces[0]?.id ?? null,
    queryClient,
    rest,
  });
  const json = html.match(/<pre>(.*)<\/pre>/s)?.[1] ?? "null";
  return JSON.parse(json.replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
}

describe("the « ⋯ » of the space's settings", () => {
  const pages = (permissions: string[], rest?: StudioRest) =>
    probe(
      () => {
        const { items, current } = useWorkingSpaceSettingsPages();
        return { to: items.map((item) => item.to), current: current?.to ?? null };
      },
      [testSpace("spc_a", permissions)],
      { rest },
    ) as { to: string[]; current: string | null };

  it("lists only the pages the caller reaches, in the settings' order", () => {
    expect(pages(["webhooks:read", "space-members:read"]).to).toEqual([
      "/o/acme/s/spc_a/settings/members",
      "/o/acme/s/spc_a/settings/webhooks",
    ]);
  });

  it("names the page on screen, a webhook's detail marking Webhooks", () => {
    expect(pages(["webhooks:read", "api-keys:read"], "settings/webhooks/wh_1").current).toBe(
      "/o/acme/s/spc_a/settings/webhooks",
    );
    expect(pages(["webhooks:read"], "dashboard").current).toBeNull();
  });
});

describe("the space's settings entry in « Tous les espaces »", () => {
  // spc_a administers its webhooks only; spc_b its members and API keys; spc_c nothing of it.
  const spaces = [
    testSpace("spc_a", ["webhooks:read", "agents:read"]),
    testSpace("spc_b", ["space-members:read", "api-keys:read"]),
    testSpace("spc_c", ["agents:read"]),
  ];
  const ENTRY = "Réglages d'un espace";

  it("is one button opening a menu, with no page of its own", () => {
    const html = navFor(["agents:read"], spaces, true);
    const button = html.match(/<button[^>]*>(?:(?!<\/button>).)*Réglages d'un espace/s)?.[0];
    expect(button).toContain('aria-haspopup="menu"');
    expect(button).toContain('data-sidebar="menu-button"');
    expect(html).not.toContain('href="/o/acme/s/all/settings"');
    expect(html).not.toContain("Réglages de l'espace");
    // Under the same heading « Espace » as in a space.
    const heading = html.lastIndexOf('data-sidebar="group-label"', html.indexOf(ENTRY));
    expect(html.slice(heading)).toMatch(/^[^>]*>Espace<\/div>/);
  });

  it("lists the spaces that qualify, each leading to its settings, its pages judged by its own grants", () => {
    const listed = probe(
      () =>
        useAllSpacesSettingsMenu().spaces.map(({ space, index, items }) => [
          space.id,
          index,
          items.map((i) => i.to),
        ]),
      spaces,
      { overview: true },
    );
    expect(listed).toEqual([
      ["spc_a", "/o/acme/s/spc_a/settings", ["/o/acme/s/spc_a/settings/webhooks"]],
      [
        "spc_b",
        "/o/acme/s/spc_b/settings",
        ["/o/acme/s/spc_b/settings/members", "/o/acme/s/spc_b/settings/api-keys"],
      ],
    ]);
  });

  it("puts the personal space first and leaves out a space that cannot be entered", () => {
    const listed = probe(
      () => useAllSpacesSettingsMenu().spaces.map(({ space }) => space.id),
      [
        testSpace("spc_a", ["webhooks:read"]),
        { ...testSpace("spc_b", ["webhooks:read"]), access: "closed" },
        { ...testSpace("spc_c", ["webhooks:read"]), personal: true },
      ],
      { overview: true },
    );
    expect(listed).toEqual(["spc_c", "spc_a"]);
  });

  it("is absent when no space qualifies", () => {
    const html = navFor(["agents:read"], [spaces[2]!, testSpace("spc_d", ["runs:read"])], true);
    expect(html).not.toContain(ENTRY);
  });

  it("offers the organization's spaces page at its foot only to a caller who reaches it", () => {
    const footer = (orgPermissions: string[]) =>
      probe(() => useAllSpacesSettingsMenu().orgSpacesHref ?? null, spaces, {
        overview: true,
        orgPermissions,
      });
    expect(footer(["spaces:read"])).toBe("/o/acme/settings/spaces");
    expect(footer([])).toBeNull();
  });
});
