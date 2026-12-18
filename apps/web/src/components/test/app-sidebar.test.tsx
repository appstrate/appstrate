// SPDX-License-Identifier: Apache-2.0

/**
 * The shell's entries are the same in and out of « Tous les espaces »: the catalogue names no
 * space (its add menu names each deed's), so its entry is judged as its page is, by the route's
 * verdict, and opens without asking for a space.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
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

/** Whether the Catalogue entry shows: its menu is always drawn, `hidden` when not offered. */
function catalogueShown(html: string): boolean {
  const entry = html.indexOf("<span>Catalogue</span>");
  const menu = html.slice(html.lastIndexOf("<ul", entry), entry);
  return entry >= 0 && !menu.slice(0, menu.indexOf(">")).includes("hidden");
}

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

describe("the sidebar of a role without the Studio", () => {
  it("offers the Catalogue in the chat: it belongs to the organization, not to a product", () => {
    const html = renderInSpace(
      <SidebarProvider>
        <AppSidebar product="chat" />
      </SidebarProvider>,
      {
        spanning: false,
        queryClient: memberSpaceClient([
          testSpace("spc_a", ["chat:read", "spaces:read"], "Atelier", { studio: false }),
        ]),
      },
    );
    expect(catalogueShown(html)).toBe(true);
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
      { spanning: false, queryClient: memberSpaceClient([testSpace("spc_a", ["runs:read"])]) },
    );

  it("carries the same Settings entry in the chat as in Studio, on every format", () => {
    for (const product of ["chat", "studio"] as const) {
      const html = render(product);
      const entry = html.indexOf("<span>Paramètres</span>");
      expect(entry).toBeGreaterThan(-1);
      expect(html.slice(html.lastIndexOf("<ul", entry), entry)).not.toContain("max-md:hidden");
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
    expect(render("studio")).toContain("<span>Réglages de l'espace</span>");
    expect(render("chat")).not.toContain("Réglages de l'espace");
  });
});
