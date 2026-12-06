// SPDX-License-Identifier: Apache-2.0

/**
 * What the catalogue map says of a package in each team space, read-only: running, placed and
 * switched off, or absent; how many team spaces run it, or « Toutes » for every one. The audience
 * dialog reads a placement that is off by its tick alone.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LibraryPackageItem, LibrarySpace } from "../../hooks/use-library.ts";
import type { CardItem } from "../../lib/package-card-item.ts";
import type { DataColumn } from "../data-table.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { useCatalogueSpaceColumns } = await import("../catalogue-columns.tsx");
const { AudienceSpaceList } = await import("../package-audience/audience-space-list.tsx");
const { audienceSpaceRows } = await import("../../lib/audience-spaces.ts");
const { NO_OFFER } = await import("../../lib/org-offer-change.ts");
const { cataloguePlacement } = await import("../../lib/catalogue-placement.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const SPACES: LibrarySpace[] = [
  { id: "spc_on", name: "Allumé", isDefault: true },
  { id: "spc_off", name: "Éteint", isDefault: false },
  { id: "spc_none", name: "Absent", isDefault: false },
];

const PACKAGE: LibraryPackageItem = {
  id: "@acme/notes",
  type: "skill",
  source: "local",
  name: "Notes",
  description: "",
  home_space_id: "spc_on",
  home_writable: true,
  home_deletable: true,
  home_shareable: true,
  org_offer: null,
  org_offerable: false,
  active_by_default: false,
  activation: [],
  placements: [
    { space_id: "spc_on", via: "home", state: "active", shared_by: null },
    {
      space_id: "spc_off",
      via: "shared",
      state: "inactive",
      shared_by: { user_id: "usr_bob", name: "Bob Martin" },
    },
  ],
};
const PLACEMENT = cataloguePlacement(PACKAGE, "spc_on");

/** Each column's cell, rendered on its own, by column id. */
function cells(everyTeamSpace = false): Record<string, string> {
  let columns: DataColumn<CardItem>[] = [];
  function Probe(): ReactElement | null {
    columns = useCatalogueSpaceColumns({
      spaces: SPACES,
      currentSpaceId: "spc_on",
      placementOf: () => PLACEMENT,
      everyTeamSpaceOf: () => everyTeamSpace,
    });
    return null;
  }
  render(<Probe />);
  const item = { id: PACKAGE.id, displayName: "Notes", type: "skill" } as CardItem;
  return Object.fromEntries(columns.map((column) => [column.id, render(<>{column.cell(item)}</>)]));
}

describe("the map", () => {
  const html = cells();

  it("says running, placed and off, or absent, with no control", () => {
    expect(html["space:spc_on"]).toContain(`>${settingsFr["catalogue.filter.active"]}<`);
    expect(html["space:spc_off"]).toContain(`>${settingsFr["catalogue.filter.inactive"]}<`);
    expect(html["space:spc_none"]).toContain(">—<");
    for (const cell of Object.values(html)) {
      expect(cell).not.toContain("<button");
      expect(cell).not.toContain('role="switch"');
    }
  });

  it("counts the team spaces it runs in, or says « Toutes » for every one", () => {
    expect(html["team-spaces"]).toContain(">1<");
    expect(cells(true)["team-spaces"]).toContain(`>${settingsFr["catalogue.allTeamsShort"]}<`);
  });
});

describe("the audience dialog", () => {
  const dialogSpaces = render(
    <AudienceSpaceList
      rows={audienceSpaceRows(
        PACKAGE,
        SPACES.map((space) => ({
          ...space,
          icon: null,
          color: null,
          member: true,
        })),
        NO_OFFER,
        {},
        new Set(),
      )}
      hereSpaceId="spc_on"
      onToggle={() => {}}
      onMarkRemoval={() => {}}
      all={false}
      allSummary=""
    />,
  );

  it("reads a shared placement that is off by its tick alone, with no status line", () => {
    const tag = (testId: string) => {
      const at = dialogSpaces.indexOf(`data-testid="${testId}"`);
      return dialogSpaces.slice(dialogSpaces.lastIndexOf("<", at), dialogSpaces.indexOf(">", at));
    };
    expect(tag("audience-space-spc_off")).toContain('aria-checked="false"');
    expect(dialogSpaces).not.toContain(settingsFr["catalogue.filter.inactive"]);
    expect(dialogSpaces).not.toContain("Bob Martin");
  });
});
