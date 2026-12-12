// SPDX-License-Identifier: Apache-2.0

// The Organization frame draws two layouts on one shell: the catalogue's (its kinds) and the
// settings' (the organization's, then « Moi ici »). Both rails open on « Retour », the
// organization's tile and its name.

import { describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { OrganizationFrame } = await import("../organization-frame.tsx");
const { memberSpaceClient } = await import("../../test/space-context.ts");
const { renderAtAddress } = await import("../../test/render-at-address.ts");
const { scopeMemoryStore } = await import("../../stores/scope-memory-store.ts");
await i18nReady;

const t = i18n.getFixedT("fr");

function frameAt(path: string) {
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
  return renderAtAddress(<OrganizationFrame />, { path, queryClient: qc });
}

const rail = (html: string) => html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));

/** Where « Retour » leads: the `href` of the link labelled with it. */
function backHref(html: string): string | undefined {
  const label = `aria-label="${t("common:btn.back")}"`;
  const at = html.indexOf(label);
  const tag = html.slice(html.lastIndexOf("<a ", at), html.indexOf(">", at));
  return /href="([^"]*)"/.exec(tag)?.[1];
}

/** The frame with `workReturn` the Work address remembered for the organization, if any. */
function frameReturningTo(workReturn: string | undefined) {
  const memory = spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
    ...scopeMemoryStore.getInitialState(),
    workReturn: workReturn ? { org_1: workReturn } : {},
  });
  try {
    return rail(frameAt("/o/acme/settings/general"));
  } finally {
    memory.mockRestore();
  }
}

describe("the Organization frame", () => {
  it("draws the catalogue's kinds, and nothing of the settings, on the catalogue", () => {
    for (const path of ["/o/acme/catalogue/agent", "/o/acme/packages/@acme/notes"]) {
      const html = rail(frameAt(path));
      expect(html).toContain(`>${t("common:nav.catalogue")}<`);
      // The settings' first entry, which every member reaches.
      expect(html).not.toContain('href="/o/acme/settings/general"');
    }
  });

  it("draws the settings, and not the catalogue's kinds, on a settings page", () => {
    const html = rail(frameAt("/o/acme/settings/general"));
    expect(html).toContain('href="/o/acme/settings/general"');
    expect(html).not.toContain('href="/o/acme/catalogue/agent"');
  });

  it("opens its rail on « Retour », the organization's tile and its name", () => {
    const html = rail(frameAt("/o/acme/settings/general"));
    expect(html).toContain(`aria-label="${t("common:btn.back")}"`);
    expect(html).toContain(">Acme</span>");
  });

  it("leads « Retour » to the Work address last left here, else to the organization's home", () => {
    expect(backHref(frameReturningTo("/o/acme/s/spc_1/agents"))).toBe("/o/acme/s/spc_1/agents");
    expect(backHref(frameReturningTo(undefined))).toBe("/o/acme");
  });
});
