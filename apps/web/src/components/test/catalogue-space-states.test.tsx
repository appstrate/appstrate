// SPDX-License-Identifier: Apache-2.0

/**
 * What the catalogue says of a package in each space: a placed-but-off switch is told apart from
 * a package never placed there, a shared placement that is off says what switching it on consents
 * to, and the audience dialog names who shared it.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { LibraryPackageItem, LibrarySpace } from "../../hooks/use-library.ts";
import type { CardItem } from "../../lib/package-card-item.ts";
import type { DataColumn } from "../data-table.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { useCatalogueSpaceColumns } = await import("../catalogue-columns.tsx");
const { CataloguePreview } = await import("../catalogue-preview.tsx");
const { AudienceSpaceList } = await import("../package-audience/audience-space-list.tsx");
const { audienceSpaceRows } = await import("../../lib/audience-spaces.ts");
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
const ALLOWED = { allowed: true, refusal: null } as const;

/** Each space's cell, rendered on its own. */
function cells(): Record<string, string> {
  let columns: DataColumn<CardItem>[] = [];
  function Probe(): ReactElement | null {
    columns = useCatalogueSpaceColumns({
      spaces: SPACES,
      currentSpaceId: "spc_on",
      placementOf: () => PLACEMENT,
      gateOf: () => ALLOWED,
      busy: false,
      onSetActive: () => {},
    });
    return null;
  }
  render(<Probe />);
  const item = { id: PACKAGE.id, displayName: "Notes", type: "skill" } as CardItem;
  return Object.fromEntries(
    SPACES.map((space) => [
      space.id,
      render(<>{columns.find((c) => c.id === `space:${space.id}`)!.cell(item)}</>),
    ]),
  );
}

describe("a package's cell in each space", () => {
  const html = cells();

  it("says « switched off » where it is placed and off, and nothing where it was never placed", () => {
    expect(html.spc_off).toContain(`>${settingsFr["catalogue.filter.inactive"]}<`);
    expect(html.spc_none).not.toContain(`>${settingsFr["catalogue.filter.inactive"]}<`);
    expect(html.spc_on).not.toContain(`>${settingsFr["catalogue.filter.inactive"]}<`);
  });

  it("says on a shared placement that is off what switching it on consents to", () => {
    expect(html.spc_off).toContain(`title="${settingsFr["catalogue.sheet.offerCredentials"]}"`);
    expect(html.spc_on).not.toContain(settingsFr["catalogue.sheet.offerCredentials"]);
    expect(html.spc_none).not.toContain(settingsFr["catalogue.sheet.offerCredentials"]);
  });
});

describe("the sheet and its audience dialog", () => {
  const sheet = render(
    <CataloguePreview
      item={PACKAGE}
      type="skill"
      icon={null}
      spaces={SPACES}
      placement={PLACEMENT}
      integrations={[]}
      agents={[]}
    />,
  );
  const dialogSpaces = render(
    <AudienceSpaceList
      packageName="Notes"
      rows={audienceSpaceRows(
        PACKAGE,
        SPACES.map((space) => ({ ...space, personal: false, member: true })),
        "none",
        {},
        new Set(),
      )}
      hereSpaceId="spc_on"
      onToggle={() => {}}
      onMarkRemoval={() => {}}
    />,
  );

  it("reads a shared placement that is off like any inactive one, and names who shared it", () => {
    const inactive = settingsFr["catalogue.filter.inactive"];
    const by = settingsFr["catalogue.sheet.sharedBy"].replace("{{name}}", "Bob Martin");
    expect(dialogSpaces).toContain(`${inactive} · ${by}`);
  });

  it("no longer announces a pending offer", () => {
    expect(sheet).not.toContain("a partagé cet élément");
  });
});
