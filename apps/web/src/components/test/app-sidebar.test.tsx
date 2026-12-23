// SPDX-License-Identifier: Apache-2.0

/**
 * The one sidebar of the Studio and the chat, and its profile menu. The catalogue names no space
 * (its add menu names each deed's), so its entry is judged as its page is, by the route's verdict,
 * and opens without asking for a space.
 */

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";

const appConfig = { features: {} as Record<string, boolean>, trustedOrigins: [] };
installFakeStorage({
  __APP_CONFIG__: appConfig,
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }),
});

// The profile menu pulls in the theme store (paints `<html>` at import) and sonner (injects a
// `<style>` at import): a stub keeps both inert.
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add() {}, remove() {} } },
    querySelector: () => null,
    head: { appendChild() {} },
    createElement: () => ({ appendChild() {} }),
    createTextNode: () => ({}),
  },
});
afterAll(() => {
  if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
  else delete (globalThis as { document?: unknown }).document;
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { AppSidebar } = await import("../app-shell.tsx");
const { useOrganizationMenu } = await import("../../hooks/use-organization-menu.ts");
const { render: renderAt } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

/**
 * The sidebar standing in spc_a, which reads the catalogue when `workingReads`; spc_b does. Under
 * « Tous les espaces » it stands in no space: the organization's grants decide, `orgReads`.
 */
const sidebar = (overview: boolean, workingReads = false, orgReads = workingReads): string => {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["runs:read", "agents:read", ...(workingReads ? ["spaces:read"] : [])]),
    testSpace("spc_b", ["runs:read", "spaces:read"]),
  ]);
  queryClient.setQueryData(
    ["orgs"],
    [
      {
        id: "org_1",
        name: "Acme",
        slug: "acme",
        role: "member",
        permissions: orgReads ? ["spaces:read"] : [],
      },
    ],
  );
  // The sidebar sits in no page space.
  return renderInSpace(
    <SidebarProvider>
      <AppSidebar product="studio" />
    </SidebarProvider>,
    { spanning: overview, readSpace: false, queryClient },
  );
};

const catalogueShown = (html: string) => html.includes("<span>Catalogue</span>");

describe("the sidebar in « Tous les espaces »", () => {
  it("offers the Catalogue where its route opens, across spaces as in one space", () => {
    for (const overview of [true, false]) {
      expect({ overview, shown: catalogueShown(sidebar(overview, true)) }).toEqual({
        overview,
        shown: true,
      });
      expect({ overview, shown: catalogueShown(sidebar(overview, false)) }).toEqual({
        overview,
        shown: false,
      });
    }
  });

  it("judges it across spaces by the organization's grants, as the catalogue's own gate does", () => {
    // The working space reads it, the organization does not: no page space under `all`.
    expect(catalogueShown(sidebar(true, true, false))).toBe(false);
    expect(catalogueShown(sidebar(false, true, false))).toBe(true);
  });

  it("links it straight to the catalogue: no space is asked for", () => {
    expect(sidebar(true, true)).toContain('href="/o/acme/catalogue"');
  });
});

describe("the profile menu's section", () => {
  afterEach(() => {
    appConfig.features = {};
  });

  /** The section as read: its heading, then each entry's label and address. */
  function Section() {
    const menu = useOrganizationMenu();
    return (
      <pre>
        {JSON.stringify(
          menu && [
            menu.name,
            ...menu.items.map(({ labelKey, to }) => [i18n.t(labelKey, { ns: "settings" }), to]),
          ],
        )}
      </pre>
    );
  }
  const read = (html: string): unknown => JSON.parse(html.match(/<pre>(.*)<\/pre>/s)?.[1] ?? "");
  const section = (
    rest: "dashboard" | "chat",
    permissions: string[],
    { studio = true, spanning = false }: { studio?: boolean; spanning?: boolean } = {},
  ) =>
    read(
      renderInSpace(<Section />, {
        spanning,
        readSpace: false,
        rest,
        queryClient: memberSpaceClient([testSpace("spc_a", permissions, "Atelier", { studio })]),
      }),
    );

  it("lists the reader's pages, the catalogue and the settings under the organization's name", () => {
    appConfig.features = { mcp: true };
    for (const rest of ["dashboard", "chat"] as const) {
      expect(section(rest, ["spaces:read"])).toEqual([
        "Acme",
        ["Mon accès", "/o/acme/me/access"],
        ["Connecter une application", "/o/acme/me/apps"],
        ["Catalogue", "/o/acme/catalogue"],
        ["Paramètres", "/o/acme/settings"],
      ]);
    }
  });

  it("keeps the catalogue and the settings within reach of a role that shows only the chat", () => {
    expect(section("chat", ["chat:read", "spaces:read"], { studio: false })).toEqual([
      "Acme",
      ["Mon accès", "/o/acme/me/access"],
      ["Catalogue", "/o/acme/catalogue"],
      ["Paramètres", "/o/acme/settings"],
    ]);
  });

  it("offers « Connecter une application » where either of its modules is loaded", () => {
    for (const [features, offered] of [
      [{}, false],
      [{ oidc: true }, true],
      [{ mcp: true }, true],
    ] as const) {
      appConfig.features = features;
      const shown = JSON.stringify(section("chat", [])).includes("Connecter une application");
      expect({ features, shown }).toEqual({ features, shown: offered });
    }
  });

  it("leaves the catalogue out for a role its page refuses, in a space and across them", () => {
    for (const spanning of [false, true]) {
      expect(section("dashboard", ["runs:read"], { spanning })).toEqual([
        "Acme",
        ["Mon accès", "/o/acme/me/access"],
        ["Paramètres", "/o/acme/settings"],
      ]);
    }
  });

  it("is absent where the address names no organization, as in the Instance shell", () => {
    const html = renderAt(<Section />, {
      queryClient: memberSpaceClient([testSpace("spc_a", ["spaces:read"])]),
      initialEntries: ["/"],
    });
    expect(read(html)).toBeNull();
  });
});

describe("the drawer's head", () => {
  const render = (product: "studio" | "chat") =>
    renderInSpace(
      <SidebarProvider>
        <AppSidebar product={product} />
      </SidebarProvider>,
      { spanning: false, queryClient: memberSpaceClient([testSpace("spc_a", ["runs:read"])]) },
    );

  it("closes from its own corner in every product, the drawer being the whole screen on a phone", () => {
    for (const product of ["chat", "studio"] as const) {
      expect(render(product)).toContain('data-testid="sidebar-close"');
    }
  });

  it("holds the bell below md, just before the close button", () => {
    for (const product of ["chat", "studio"] as const) {
      const html = render(product);
      const bell = html.match(/<button[^>]*aria-label="Notifications"[^>]*>/)?.[0] ?? "";
      expect(bell).toMatch(/class="[^"]*md:hidden/);
      expect(bell).not.toContain("max-md:hidden");
      expect(html.indexOf(bell)).toBeLessThan(html.indexOf('data-testid="sidebar-close"'));
    }
  });

  it("sizes the switcher to its names on a phone, its chevrons right after them", () => {
    const html = render("studio");
    const trigger = html.match(/<button[^>]*data-testid="org-switcher-button"[^>]*>/)?.[0] ?? "";
    // The sidebar's width from md up only.
    expect(trigger).toMatch(/class="[^"]*max-w-full md:w-full/);
    expect(trigger).not.toMatch(/class="[^"]*(?<![:\w-])w-full/);
    const names = html
      .slice(html.indexOf(trigger))
      .match(/<span class="([^"]*leading-tight[^"]*)"/)?.[1];
    expect(names?.split(" ")).toContain("md:flex-1");
    expect(names?.split(" ")).not.toContain("flex-1");
  });
});

describe("the drawer's footer", () => {
  const render = (product: "studio" | "chat") =>
    renderInSpace(
      <SidebarProvider>
        <AppSidebar product={product} />
      </SidebarProvider>,
      {
        spanning: false,
        queryClient: memberSpaceClient([testSpace("spc_a", ["runs:read", "spaces:read"])]),
      },
    );

  it("leaves the catalogue and the settings to the navigation and the profile menu", () => {
    for (const product of ["chat", "studio"] as const) {
      const html = render(product);
      const foot = html.slice(html.indexOf('data-sidebar="footer"'));
      expect(foot).toContain('aria-label="Menu utilisateur"');
      expect(foot).not.toContain('data-sidebar="menu-button"');
    }
    // The chat's sidebar keeps its room for the conversations.
    expect(catalogueShown(render("chat"))).toBe(false);
    expect(render("chat")).not.toContain("/o/acme/settings");
  });
});

describe("the credit gauge", () => {
  afterEach(() => {
    appConfig.features = {};
  });

  const render = (product: "studio" | "chat", usage_percent: number) => {
    const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read", "billing:read"])]);
    queryClient.setQueryData(
      ["get", "/api/billing", { params: { header: { "X-Org-Id": "org_1" } } }],
      { usage_percent, credits_used: usage_percent, credit_quota: 100 },
    );
    return renderInSpace(
      <SidebarProvider>
        <AppSidebar product={product} />
      </SidebarProvider>,
      { spanning: false, queryClient },
    );
  };

  it("warns from 70 % in both products, at the foot, above the profile", () => {
    appConfig.features = { billing: true };
    for (const product of ["chat", "studio"] as const) {
      const html = render(product, 70);
      const gauge = html.indexOf('href="/o/acme/settings/billing"');
      expect(gauge).toBeGreaterThan(html.indexOf('data-sidebar="footer"'));
      expect(gauge).toBeLessThan(html.indexOf('aria-label="Menu utilisateur"'));
      expect(render(product, 69)).not.toContain("/o/acme/settings/billing");
    }
  });
});

describe("the space's settings entry", () => {
  const render = (product: "studio" | "chat") =>
    renderInSpace(
      <SidebarProvider>
        <AppSidebar product={product} />
      </SidebarProvider>,
      {
        spanning: false,
        queryClient: memberSpaceClient([testSpace("spc_a", ["runs:read", "space-settings:write"])]),
      },
    );

  it("sits in the Studio's sidebar and never in the chat's", () => {
    expect(render("studio")).toContain(`aria-label="Réglages de l'espace"`);
    expect(render("chat")).not.toContain("Réglages de l'espace");
  });
});
