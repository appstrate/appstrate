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
  __APP_CONFIG__: { features: { webhooks: true, chat: true }, trustedOrigins: [] },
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

/** The groups as read: each heading, then the visible label of each of its entries. */
function groupsOf(html: string): [heading: string, ...entries: string[]][] {
  const text = (markup: string) => markup.replace(/<[^>]*>/g, "").trim();
  return html
    .split(/<div[^>]*data-sidebar="group"[^>]*>/)
    .slice(1)
    .map((group) => [
      text(group.match(/<div[^>]*data-sidebar="group-label"[^>]*>.*?<\/div>/s)?.[0] ?? ""),
      ...[...group.matchAll(/<(a|button)[^>]*data-sidebar="menu-button"[^>]*>.*?<\/\1>/gs)].map(
        (m) => text(m[0]),
      ),
    ]);
}

/** The opening tag of the link named `name`. */
const linkNamed = (html: string, name: string) =>
  [...html.matchAll(/<a[^>]*>/g)].map((m) => m[0]).find((a) => a.includes(`aria-label="${name}"`));

describe("the main navigation", () => {
  it("draws no Construire heading over a role that reaches none of its entries", () => {
    const html = navFor(["runs:read", "files:read"]);
    expect(html).toContain("<span>Runs</span>");
    expect(html).not.toContain("Construire");
  });

  const EVERYTHING = [
    "agents:read",
    "skills:read",
    "integrations:read",
    "schedules:read",
    "files:read",
    "runs:read",
    "spaces:read",
    "space-settings:write",
  ];

  it("reads the same three groups in one space and in « Tous les espaces »", () => {
    for (const overview of [false, true]) {
      expect(groupsOf(navFor(EVERYTHING, undefined, overview))).toEqual([
        ["Activité", "Dashboard", "Fichiers", "Runs"],
        ["Construire", "Agents", "Skills", "Intégrations", "Planifications", "Catalogue"],
        ["Réglages", "Espace", "Organisation"],
      ]);
    }
  });

  it("draws Construire with the Catalogue alone for a role that reaches it and no page there", () => {
    expect(groupsOf(navFor(["runs:read", "spaces:read"]))).toContainEqual([
      "Construire",
      "Catalogue",
    ]);
  });

  const CHAT = ["chat:write", "chat:read", "mcp:read"];

  it("opens Réglages on « Mon assistant » in every space, for who may write in the chat", () => {
    // Webhooks is the one page of its settings a personal space keeps.
    const own = testSpace("spc_a", [...EVERYTHING, ...CHAT, "webhooks:read"]);
    const personal = [{ ...own, personal: true }];
    for (const [spaces, overview, at] of [
      [undefined, false, "spc_a"],
      [undefined, true, "all"],
      [personal, false, "spc_a"],
    ] as const) {
      const html = navFor([...EVERYTHING, ...CHAT], spaces && [...spaces], overview);
      const groups = groupsOf(html);
      expect(groups.slice(-1)).toEqual([["Réglages", "Mon assistant", "Espace", "Organisation"]]);
      expect(groups[1]).not.toContain("Mon assistant");
      expect(html).toContain(`href="/o/acme/s/${at}/assistant"`);
    }
    expect(navFor([...EVERYTHING, "chat:read"])).not.toContain("Mon assistant");
  });

  it("leads a role with the chat and nothing of the Studio to its assistant, marked where it is", () => {
    const html = navFor(CHAT, undefined, false, "assistant");
    expect(groupsOf(html).slice(-1)).toEqual([["Réglages", "Mon assistant", "Organisation"]]);
    expect(html.match(/<a[^>]*data-active="true"[^>]*>/g)).toEqual([
      expect.stringContaining('href="/o/acme/s/spc_a/assistant"'),
    ]);
  });

  it("opens the organization's catalogue, whatever the space", () => {
    for (const overview of [false, true]) {
      expect(navFor(["spaces:read"], undefined, overview)).toContain('href="/o/acme/catalogue"');
    }
  });

  it("opens the organization's settings from « Organisation », named in full, for every role", () => {
    for (const overview of [false, true]) {
      const html = navFor(["runs:read"], undefined, overview);
      expect(groupsOf(html)).toContainEqual(["Réglages", "Organisation"]);
      expect(linkNamed(html, "Paramètres de l'organisation")).toContain('href="/o/acme/settings"');
    }
  });
});

describe("the navigation while the permissions load", () => {
  it("holds the place of its three groups and of every row they may hold", () => {
    // The space listing has not answered.
    const queryClient = new QueryClient();
    queryClient.setQueryData(["orgs"], [{ id: "org_1", slug: "acme", role: "member" }]);
    const html = renderInSpace(
      <SidebarProvider>
        <NavOrg />
      </SidebarProvider>,
      { spanning: false, readSpace: false, spaceId: "spc_a", queryClient },
    );
    const rows = html
      .split('data-sidebar="group"')
      .slice(1)
      .map((group) => group.match(/data-sidebar="menu-skeleton"/g)?.length);
    expect(rows).toEqual([3, 5, 3]);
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
  // The link reads « Espace » under its group « Réglages », named in full for who does not see it.
  const ENTRY = `aria-label="Réglages de l'espace"`;
  const activeLinks = (html: string) =>
    [...html.matchAll(/<a[^>]*data-active="true"[^>]*>/g)].map((m) => m[0]);

  it("leads to the space's settings, its pages under its « ⋯ » and not in the sidebar", () => {
    const html = navFor([...ADMIN, "agents:read"]);
    expect(groupsOf(html).slice(-1)).toEqual([["Réglages", "Espace", "Organisation"]]);
    expect(linkNamed(html, "Réglages de l'espace")).toContain('href="/o/acme/s/spc_a/settings"');
    expect(html).not.toContain("<span>Webhooks</span>");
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
    // The organization's entry stays under the heading.
    expect(groupsOf(navFor(["agents:read"])).slice(-1)).toEqual([["Réglages", "Organisation"]]);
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
    const button = html.match(/<button[^>]*aria-label="Réglages d'un espace"[^>]*>/)?.[0];
    expect(button).toContain('aria-haspopup="menu"');
    expect(button).toContain('data-sidebar="menu-button"');
    expect(html).not.toContain('href="/o/acme/s/all/settings"');
    expect(html).not.toContain("Réglages de l'espace");
    // In the same place, under the same label, as in a space.
    expect(groupsOf(html).slice(-1)).toEqual([["Réglages", "Espace", "Organisation"]]);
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

  it("counts every run in flight, and one unread per conversation", () => {
    let queryClient!: QueryClient;
    navFor(["runs:read"], undefined, false, "dashboard", (client) => (queryClient = client));
    const asked = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["paginated-runs"] })
      .map((query) => query.queryKey[3] as { unread?: boolean; status?: string; fold?: string });
    expect(asked.find(({ status }) => status)!.fold).toBeUndefined();
    expect(asked.find(({ unread }) => unread)!.fold).toBe("conversation");
  });
});
