// SPDX-License-Identifier: Apache-2.0

// The Organization shell draws three layouts, picked by the address: the catalogue's (its kinds),
// the onboarding's (its steps) and the settings' (the organization's, then « Moi ici »). Every
// rail opens on « Retour », the organization's tile and its name, in a row as tall as the header.

import { describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { OrganizationShell } = await import("../organization-shell.tsx");
const { memberSpaceClient } = await import("../../test/space-context.ts");
const { renderAtAddress } = await import("../../test/render-at-address.ts");
const { scopeMemoryStore } = await import("../../stores/scope-memory-store.ts");
await i18nReady;

const t = i18n.getFixedT("fr");

function shellAt(path: string) {
  const qc = memberSpaceClient([]);
  // An owner's grants: every entry of both layouts is reachable.
  qc.setQueryData(
    ["orgs"],
    [
      {
        id: "org_1",
        name: "Acme",
        slug: "acme",
        role: "owner",
        permissions: ["spaces:read", "org:read", "members:read", "models:read"],
      },
    ],
  );
  return renderAtAddress(<OrganizationShell />, { path, queryClient: qc });
}

const rail = (html: string) => html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));

/** Where « Retour » leads: the `href` of the link labelled with it. */
function backHref(html: string): string | undefined {
  const label = `aria-label="${t("common:btn.back")}"`;
  const at = html.indexOf(label);
  const tag = html.slice(html.lastIndexOf("<a ", at), html.indexOf(">", at));
  return /href="([^"]*)"/.exec(tag)?.[1];
}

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
});
