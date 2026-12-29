// SPDX-License-Identifier: Apache-2.0

/**
 * What the catalogue map says of a package in each team space, read-only: running, placed and
 * switched off, or absent; how many team spaces « Accès » chose beyond its home, or « Tous » for
 * every one.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LibraryPackageItem, LibraryResponse } from "../../hooks/use-library.ts";
import type { CardItem } from "../../lib/package-card-item.ts";
import type { DataColumn } from "../data-table.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { useCatalogueSpaceColumns } = await import("../catalogue-columns.tsx");
const { cataloguePlacement } = await import("../../lib/catalogue-placement.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const SPACES: LibraryResponse["spaces"] = [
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
  icon: null,
  source_kind: null,
  replaced_by: null,
  home_space_id: "spc_on",
  home_writable: true,
  home_deletable: true,
  access: { all_team_spaces: false, space_ids: [] },
  allowed_actions: ["choose_spaces"],
  active_by_default: false,
  used_by_agents: 0,
  is_assistant: false,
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
function cells(placement = PLACEMENT): Record<string, string> {
  let columns: DataColumn<CardItem>[] = [];
  function Probe(): ReactElement | null {
    columns = useCatalogueSpaceColumns({
      spaces: SPACES,
      placementOf: () => placement,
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

  it("checks it when it runs in at least one space, and says no count", () => {
    expect(html.active).toContain(`>${settingsFr["catalogue.activeSomewhere"]}<`);
    expect(html.active?.replace(/<[^>]*>/g, "")).toBe(settingsFr["catalogue.activeSomewhere"]);
    const nowhere = cells({ ...PLACEMENT, activeIn: [] }).active;
    expect(nowhere).toContain(">—<");
  });
});
