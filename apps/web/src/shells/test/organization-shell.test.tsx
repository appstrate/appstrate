// SPDX-License-Identifier: Apache-2.0

// The Organization shell draws three layouts, picked by the address: the catalogue's (its kinds),
// the onboarding's (its steps) and the settings' (the organization's, then « Moi ici »). Every
// rail opens on « Retour », the organization's tile and its name, in a row as tall as the header.
// Below `md` (these renders: no media query matches) the rail is a page: an index, the settings'
// or the catalogue's, shows its groups as the page, and a page under it leads back to that list.

import { describe, expect, it, spyOn } from "bun:test";
import { installThemeEnv } from "../../test/theme-env.ts";

// The route tree, which says what the shell draws at an address, reads the document on import.
installThemeEnv({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { OrganizationShell } = await import("../organization-shell.tsx");
const { memberSpaceClient } = await import("../../test/space-context.ts");
const { renderAtAddress } = await import("../../test/render-at-address.ts");
const { routeHandleAt } = await import("../../test/route-tree.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { $api } = await import("../../api/client.ts");
const { scopeMemoryStore } = await import("../../stores/scope-memory-store.ts");
const { QueryClient } = await import("@tanstack/react-query");
await i18nReady;

const t = i18n.getFixedT("fr");

// An owner's grants: every entry of both layouts is reachable.
const OWNER = ["spaces:read", "org:read", "members:read", "models:read"];

const LIBRARY = {
  agent: [
    libraryItem({ id: "@acme/mine", type: "agent", is_assistant: true }),
    libraryItem({ id: "@acme/reporter", type: "agent" }),
  ],
  skill: [],
  integration: [],
};

function shellAt(path: string, permissions: string[] = OWNER) {
  const qc = memberSpaceClient([]);
  qc.setQueryData(
    ["orgs"],
    [{ id: "org_1", name: "Acme", slug: "acme", role: "owner", permissions }],
  );
  const library = $api.queryOptions("get", "/api/library", {
    params: { header: { "X-Org-Id": "org_1" } },
  });
  qc.setQueryData(library.queryKey, { object: "library", spaces: [], packages: LIBRARY });
  return renderAtAddress(<OrganizationShell />, {
    path,
    queryClient: qc,
    handle: routeHandleAt(path),
  });
}

/** The page column, after the rail and the header. */
const page = (html: string) => html.slice(html.indexOf("<main"));

/** The first link carrying `marker`: where it leads and what it says. */
function linkWith(html: string, marker: string): { href?: string; label?: string } {
  const at = html.indexOf(marker);
  const tag = html.slice(html.lastIndexOf("<a ", at), html.indexOf(">", at));
  return {
    href: /href="([^"]*)"/.exec(tag)?.[1],
    label: /aria-label="([^"]*)"/.exec(tag)?.[1],
  };
}

/** The header's way back below `md`. */
const phoneBack = (html: string) => linkWith(html, 'data-testid="shell-back"');

const rail = (html: string) => html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));

/** Where « Retour » leads. */
const backHref = (html: string) => linkWith(html, `aria-label="${t("common:btn.back")}"`).href;

/** The shell with `workReturn` the Work address remembered for the organization, if any. */
function shellReturningTo(workReturn: string | undefined) {
  const memory = spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
    ...scopeMemoryStore.getInitialState(),
    workReturn: workReturn ? { org_1: workReturn } : {},
  });
  try {
    return rail(shellAt("/o/acme/settings/general"));
  } finally {
    memory.mockRestore();
  }
}

describe("the Organization shell", () => {
  it("draws the catalogue's kinds, and nothing of the settings, on the catalogue", () => {
    for (const path of ["/o/acme/catalogue/agent", "/o/acme/packages/@acme/notes"]) {
      const html = rail(shellAt(path));
      expect(html).toContain(`>${t("common:nav.catalogue")}<`);
      // The settings' first entry, which every member reaches.
      expect(html).not.toContain('href="/o/acme/settings/general"');
    }
  });

  it("counts the reader's assistant in no kind, and marks none on its package page", () => {
    /** The « Agents » entry, from its opening tag. */
    const agents = (path: string) => {
      const html = rail(shellAt(path));
      const at = html.indexOf('href="/o/acme/catalogue/agent"');
      return html.slice(html.lastIndexOf("<a ", at), html.indexOf("</a>", at) + 4);
    };
    const mine = agents("/o/acme/packages/@acme/mine");
    expect(mine.replace(/<[^>]*>/g, "")).toBe("Agents1");
    expect(mine).not.toContain('aria-current="page"');
    expect(agents("/o/acme/packages/@acme/reporter")).toContain('aria-current="page"');
  });

  it("draws the settings, and not the catalogue's kinds, on a settings page", () => {
    const html = rail(shellAt("/o/acme/settings/general"));
    expect(html).toContain('href="/o/acme/settings/general"');
    expect(html).not.toContain('href="/o/acme/catalogue/agent"');
  });

  it("draws the onboarding's steps, and nothing of the settings, on an onboarding step", () => {
    const html = rail(shellAt("/o/acme/onboarding/model"));
    expect(html).toContain(`>${t("settings:onboarding.stepsTitle")}<`);
    expect(html).toContain('href="/o/acme/onboarding/model"');
    expect(html).not.toContain('href="/o/acme/settings/general"');
  });

  it("opens its rail on « Retour », the organization's tile and its name, at the header's height", () => {
    const html = rail(shellAt("/o/acme/settings/general"));
    expect(html).toContain(`aria-label="${t("common:btn.back")}"`);
    expect(html).toContain(">Acme</span>");
    expect(html).toContain("h-header");
  });

  it("draws the shared header beside the rail, one for the page", () => {
    const html = shellAt("/o/acme/settings/general");
    expect(html.match(/<header/g)).toHaveLength(1);
  });

  it("leads « Retour » to the Work address last left here, else to the organization's home", () => {
    expect(backHref(shellReturningTo("/o/acme/s/spc_1/agents"))).toBe("/o/acme/s/spc_1/agents");
    expect(backHref(shellReturningTo(undefined))).toBe("/o/acme");
  });

  it("shows the catalogue's kinds as the page on its index, the view riding along their links", () => {
    const html = shellAt("/o/acme/catalogue?view=spaces");
    expect(page(html)).toContain(`>${t("common:nav.catalogue")}<`);
    for (const kind of ["agent", "skill", "integration"]) {
      expect(page(html)).toContain(`href="/o/acme/catalogue/${kind}?view=spaces"`);
    }
    // The list leads out of the shell, as a settings scope's list does.
    expect(phoneBack(html)).toEqual({ href: "/o/acme", label: t("common:btn.back") });
  });

  it("shows the settings' sections as the page on a scope's index, and only there", () => {
    expect(page(shellAt("/o/acme/settings"))).toContain('href="/o/acme/settings/general"');
    expect(page(shellAt("/o/acme/catalogue/agent"))).not.toContain(
      'href="/o/acme/catalogue/skill"',
    );
  });

  it("draws the gate's refusal, not an empty list, on the index of a catalogue the reader is refused", () => {
    const listPage = 'class="-mx-3 -mt-3 flex flex-col"';
    expect(page(shellAt("/o/acme/catalogue"))).toContain(listPage);
    // The page is the route's, whose gate says why.
    expect(page(shellAt("/o/acme/catalogue", ["org:read"]))).not.toContain(listPage);
  });

  it("leads a kind's list back to the catalogue's list, with its view and filters", () => {
    const back = phoneBack(shellAt("/o/acme/catalogue/agent?view=spaces&state=active"));
    expect(back.href).toBe("/o/acme/catalogue?view=spaces&amp;state=active");
    expect(back.label).toBe(
      t("settings:unifiedSettings.backTo", { title: t("common:nav.catalogue") }),
    );
  });

  it("leads a settings page back to its scope's list, and a sheet out of the shell", () => {
    expect(phoneBack(shellAt("/o/acme/settings/general")).href).toBe("/o/acme/settings");
    expect(phoneBack(shellAt("/o/acme/me/access")).href).toBe("/o/acme/me");
    expect(phoneBack(shellAt("/o/acme/packages/@acme/notes")).href).toBe("/o/acme");
    // An address of the settings that does not exist is still under their scope.
    expect(phoneBack(shellAt("/o/acme/settings/no-such-page")).href).toBe("/o/acme/settings");
  });

  it("titles a settings page in its content, Studio-style: its h1, then the actions' box", () => {
    const html = shellAt("/o/acme/settings/general");
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).not.toContain("<h1");
    const content = page(html);
    expect(content.match(/<h1/g)).toHaveLength(1);
    expect(content).toContain(`>${t("settings:orgSettings.tabGeneral")}</h1>`);
    expect(content.indexOf("data-page-actions")).toBeGreaterThan(content.indexOf("<h1"));
    // In the settings column, as the page under it.
    expect(content.indexOf("max-w-5xl")).toBeLessThan(content.indexOf("data-page-header"));
  });

  it("holds a settings page's title in its content until the permissions land", () => {
    const html = renderAtAddress(<OrganizationShell />, {
      path: "/o/acme/settings/general",
      queryClient: new QueryClient(),
      handle: routeHandleAt("/o/acme/settings/general"),
    });
    const content = page(html);
    expect(content).toContain("data-page-header");
    expect(content).not.toContain("<h1");
  });

  it("holds the catalogue's rows in place, on its rail and its phone list, until the permissions land", () => {
    const qc = new QueryClient();
    const html = renderAtAddress(<OrganizationShell />, {
      path: "/o/acme/catalogue",
      queryClient: qc,
      handle: routeHandleAt("/o/acme/catalogue"),
    });
    const rows = (part: string, height: string) =>
      part.split(`flex items-center gap-2 px-2 ${height}`).length - 1;
    expect(rows(rail(html), "h-8")).toBe(3);
    expect(rows(page(html), "h-11")).toBe(3);
  });
});
