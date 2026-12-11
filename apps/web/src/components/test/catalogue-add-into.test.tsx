// SPDX-License-Identifier: Apache-2.0

/**
 * The Découvrir card's « Ajouter » in the Organization frame: a split button naming the space it
 * adds to, with the picker of the others.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueAddButton } = await import("../catalogue-add-button.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const space = (id: string, name: string) => ({
  id,
  name,
  personal: false,
  icon: null,
  color: null,
});
const STUDIO = space("spc_studio", "Studio");
const COFFRE = space("spc_coffre", "Coffre");

const add = (spaces: ReturnType<typeof space>[], chosen = spaces[0]) =>
  render(
    <CatalogueAddButton
      state={{ space: "addable" }}
      busy={false}
      onAdd={() => {}}
      into={{ spaces, space: chosen, onPick: () => {} }}
    />,
  );

describe("« Ajouter » into a space", () => {
  it("names the chosen space, with the picker beside it when there is a choice", () => {
    const html = add([STUDIO, COFFRE], COFFRE);
    expect(html).toContain("Ajouter à Coffre");
    expect(html).toContain('data-testid="page-space-picker"');
    expect(html).toContain("Espace : Coffre");
  });

  it("has no picker to open with one possible space, yet still names it", () => {
    const html = add([STUDIO]);
    expect(html).toContain("Ajouter à Studio");
    expect(html).not.toContain('data-testid="page-space-picker"');
  });

  it("says « Ajouté » where it runs, without the split button", () => {
    const html = render(
      <CatalogueAddButton
        state={{ space: "added" }}
        busy={false}
        onAdd={() => {}}
        into={{ spaces: [STUDIO, COFFRE], space: STUDIO, onPick: () => {} }}
      />,
    );
    expect(html).toContain("Ajouté");
    expect(html).not.toContain("page-space-picker");
  });
});
