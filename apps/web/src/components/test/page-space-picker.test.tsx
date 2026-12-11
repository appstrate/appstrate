// SPDX-License-Identifier: Apache-2.0

/**
 * The split button's picker and the Actions menu that follows it, in « Tous les espaces »: the
 * page's space as an identity tile with a chevron, a tile alone when only one space is possible,
 * « Choisir un espace » while none is chosen, and nothing out of the mode.
 */

import { describe, expect, it } from "bun:test";
import { Plus } from "lucide-react";
import { DropdownMenu } from "@appstrate/ui/components/dropdown-menu";
import { ALL_SPACES, studioPath } from "../../lib/addresses.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { TEST_ORG, memberSpaceClient, renderInSpace, testSpace } =
  await import("../../test/space-context.ts");
const { PageSpaceMenuHead, PageSpacePicker } = await import("../page-space-picker.tsx");
const { PageActionsMenu } = await import("../page-actions-menu.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const ME = { ...testSpace("spc_me", ["agents:read"], "Moi"), personal: true };
const STUDIO = testSpace("spc_b", ["agents:read"]);
const COFFRE = testSpace("spc_c", ["agents:read"]);

function renderPicker(
  spaces: readonly unknown[],
  { overview = true, picked }: { overview?: boolean; picked?: string } = {},
  node: React.ReactElement = <PageSpacePicker />,
) {
  return renderInSpace(node, {
    overview,
    queryClient: memberSpaceClient(spaces),
    rest: "agents",
    pageSpace: picked
      ? {
          pathname: studioPath(
            { org: TEST_ORG.slug, space: overview ? ALL_SPACES : "spc_a" },
            "agents",
          ),
          spaceId: picked,
        }
      : undefined,
  });
}

describe("PageSpacePicker", () => {
  it("names the page's space and opens the choice of the others", () => {
    const html = renderPicker([ME, STUDIO, COFFRE], { picked: "spc_c" });
    expect(html).toContain('aria-label="Espace : Coffre"');
    expect(html).toContain('data-testid="page-space-picker"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("lucide-chevron-down");
  });

  it("is the tile alone, without a chevron, when only one space is possible", () => {
    // Only Studio reads agents (the other space only reads runs): nothing to choose.
    const html = renderPicker([STUDIO, testSpace("spc_x", ["runs:read"])], { picked: "spc_b" });
    expect(html).toContain('aria-label="Espace : Studio"');
    expect(html).not.toContain('data-testid="page-space-picker"');
    expect(html).not.toContain("lucide-chevron-down");
  });

  it("asks to choose a space when no default is eligible", () => {
    const html = renderPicker([STUDIO, COFFRE]);
    expect(html).toContain('aria-label="Choisir un espace"');
    expect(html).toContain("Choisir un espace</span>");
  });

  it("draws nothing out of the mode", () => {
    expect(renderPicker([ME, STUDIO], { overview: false })).toBe("");
  });
});

describe("PageActionsMenu in the page's space", () => {
  const actions = [{ id: "create", label: "Créer", icon: Plus, onSelect: () => {} }];
  const menu = (inPageSpace?: "menu" | "primary") => (
    <PageActionsMenu
      inPageSpace={inPageSpace}
      actions={actions}
      primary={{ id: "main", label: "Principal", icon: Plus, onSelect: () => {} }}
    />
  );

  it("is a split button whose right half is the picker, in the mode", () => {
    const html = renderPicker([ME, STUDIO], {}, menu("menu"));
    expect(html).toContain('data-slot="button-group"');
    expect(html.indexOf("data-page-actions-trigger")).toBeLessThan(
      html.indexOf('aria-label="Espace : Mon espace"'),
    );
  });

  it("splits the primary deed instead when it is the one acting in the space", () => {
    const html = renderPicker([ME, STUDIO], {}, menu("primary"));
    expect(html.indexOf('data-page-action="main"')).toBeLessThan(
      html.indexOf('aria-label="Espace : Mon espace"'),
    );
    expect(html.indexOf('aria-label="Espace : Mon espace"')).toBeLessThan(
      html.indexOf("data-page-actions-trigger"),
    );
  });

  it("stays the plain button and menu out of the mode, and without `inPageSpace`", () => {
    expect(renderPicker([ME, STUDIO], { overview: false }, menu("menu"))).not.toContain(
      "page-space-picker",
    );
    expect(renderPicker([ME, STUDIO], {}, menu())).not.toContain('aria-label="Espace :');
  });
});

describe("PageSpaceMenuHead", () => {
  const head = (spaces: readonly unknown[], options: Parameters<typeof renderPicker>[1] = {}) =>
    renderPicker(
      spaces,
      options,
      <DropdownMenu open>
        <PageSpaceMenuHead />
      </DropdownMenu>,
    );

  it("recalls the page's space as a plain line when only one is possible", () => {
    const html = head([STUDIO, testSpace("spc_x", ["runs:read"])], { picked: "spc_b" });
    expect(html).toContain("Dans l'espace Studio");
    expect(html).not.toContain('data-testid="page-space-menu-head"');
  });

  it("draws nothing out of the mode", () => {
    expect(head([ME, STUDIO], { overview: false })).toBe("");
  });
});
