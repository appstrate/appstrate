// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installThemeEnv } from "../../../test/theme-env.ts";
import i18n, { i18nReady } from "../../../i18n.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import type { StudioRest } from "../../../lib/addresses.ts";
import { settingsTrail } from "../../../lib/settings-surface.ts";
import { settingsIndexOf } from "../navigation.ts";
import { SpaceSettingsLayout } from "../space-layout.tsx";

// The route tree, which says what the pane draws at an address, reads the document on import.
installThemeEnv({
  __APP_CONFIG__: { features: { webhooks: true, oidc: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { routeHandleAt } = await import("../../../test/route-tree.ts");

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.getFixedT("fr", "settings");

// No `api-keys:read`: « Clés API » is out of reach.
const GRANTS = ["space-settings:write", "space-members:read", "end-users:read", "webhooks:read"];

const draw = (rest: StudioRest) =>
  renderInSpace(<SpaceSettingsLayout />, {
    spanning: false,
    rest,
    queryClient: memberSpaceClient([testSpace("spc_a", GRANTS)]),
    handle: routeHandleAt(`/o/acme/s/spc_a/${rest}`),
  });

/** The tabs of the tab list whose markup starts at `marker`: each link, and whether it is selected. */
function tabsAfter(html: string, marker: string) {
  const list = html.slice(html.indexOf(marker), html.indexOf("</div>", html.indexOf(marker)));
  return [...list.matchAll(/<a [^>]*aria-selected="(true|false)"[^>]*href="([^"]*)"/g)].map(
    ([, selected, href]) => ({ href, selected: selected === "true" }),
  );
}

// A static render draws no portal, so whatever it shows of the head is drawn in the content, not
// in the shell header's slots. The page draws the readable settings column, no rail of its own.
describe("the space's settings layout", () => {
  it("opens the content on the page's title, the space's pill and the actions' box", () => {
    const html = draw("settings/members");
    expect(html).toContain('data-settings-content-scope="workspace"');
    expect(html).toContain("max-w-5xl");
    expect(html).not.toContain("<aside");
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toContain(`>${t("workspaceSettings.title")}</h1>`);
    // The space's pill beside it, its name as the switcher draws it.
    expect(html).toContain('title="Atelier">Atelier</span>');
    // The actions' portal target sits at the title's right, before the tab rows.
    expect(html.indexOf("data-page-actions")).toBeGreaterThan(html.indexOf("<h1"));
    expect(html.indexOf("data-page-actions")).toBeLessThan(html.indexOf('role="tablist"'));
  });

  it("carries the entries the caller reaches as a row of tabs, the one of the URL selected", () => {
    const tabs = tabsAfter(draw("settings/members"), 'data-variant="line"');
    expect(tabs).toEqual([
      { href: "/o/acme/s/spc_a/settings/general", selected: false },
      { href: "/o/acme/s/spc_a/settings/members", selected: true },
      { href: "/o/acme/s/spc_a/settings/webhooks", selected: false },
      { href: "/o/acme/s/spc_a/settings/end-users", selected: false },
    ]);
  });

  it("names the row of entries « Réglages de l'espace » for assistive technology", () => {
    expect(draw("settings/members")).toContain(
      `data-variant="line" aria-label="${t("workspaceSettings.title")}"`,
    );
  });

  it("draws its constant title before the permissions land, holding the row of entries", () => {
    const html = renderInSpace(<SpaceSettingsLayout />, {
      spanning: false,
      rest: "settings/members",
      queryClient: new QueryClient(),
      handle: routeHandleAt("/o/acme/s/spc_a/settings/members"),
    });
    expect(html).toContain(`>${t("workspaceSettings.title")}</h1>`);
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain("flex h-11 items-center gap-4");
  });

  it("names the entry in an h2 for assistive technology, the tab row naming it on screen", () => {
    expect(draw("settings/members")).toContain(
      `<h2 class="sr-only">${t("spaceMembers.tabTitle")}</h2>`,
    );
  });

  it("draws an entry's own tabs as a lighter second row, under the entries", () => {
    const html = draw("settings/end-users/sign-in-methods");
    const entries = tabsAfter(html, 'data-variant="line"');
    expect(entries.find((tab) => tab.selected)?.href).toBe("/o/acme/s/spc_a/settings/end-users");
    const own = tabsAfter(html, 'data-variant="default"');
    // The tabs the caller reaches (no SSO without its grant), the one of the URL selected.
    expect(own).toEqual([
      { href: "/o/acme/s/spc_a/settings/end-users", selected: false },
      { href: "/o/acme/s/spc_a/settings/end-users/sign-in-methods", selected: true },
    ]);
    expect(html.indexOf('data-variant="default"')).toBeGreaterThan(
      html.indexOf('data-variant="line"'),
    );
  });

  it("leads its trail with « Réglages de l'espace », to the space's settings index", () => {
    const index = (scope: Parameters<typeof settingsIndexOf>[0]) =>
      settingsIndexOf(scope, { org: "acme", space: "spc_a" });
    expect(settingsTrail(t, "workspace", index, "spaceMembers.tabTitle")).toEqual([
      { label: "Réglages de l'espace", href: "/o/acme/s/spc_a/settings" },
      { label: "Membres" },
    ]);
  });
});
