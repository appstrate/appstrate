// SPDX-License-Identifier: Apache-2.0

/**
 * The table's « Installer la sélection »: its picker starts with no space, the button waits for the
 * reader's pick with the reason written beside it, and a pick enables it.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueBulkActivate } = await import("../catalogue-bulk-activate.tsx");
const { catalogueBulkTarget } = await import("../../lib/catalogue-space.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;
const commonFr = (await import("../../locales/fr/common.json")).default;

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
const SPACES = [STUDIO, COFFRE];

const REASON = settingsFr["catalogue.activateSelectionPickSpace"];

/** The toolbar with the target `catalogueBulkTarget` derives from `picked`. */
function bar(picked: string | null, spaces = SPACES) {
  const targetId = catalogueBulkTarget(spaces, picked);
  return render(
    <CatalogueBulkActivate
      count={2}
      spaces={spaces}
      target={spaces.find((entry) => entry.id === targetId)}
      onPick={() => {}}
      pending={false}
      onActivate={() => {}}
    />,
  );
}

/** The install button's opening tag. */
const installButton = (html: string) =>
  html.match(/<button[^>]*>(?:(?!<\/button>).)*Installer/)?.[0];

describe("« Installer la sélection »", () => {
  it("starts with no space: the picker asks, the button is disabled and says why", () => {
    const html = bar(null);
    expect(html).toContain(commonFr["pageSpace.choose"]);
    const button = installButton(html);
    expect(button).toContain('disabled=""');
    // The reason is text on the page, tied to the button, not a tooltip.
    expect(html).toContain(`>${REASON}</span>`);
    const reasonId = html.match(/<span id="([^"]+)"[^>]*>[^<]*<\/span>/)?.[1];
    expect(button).toContain(`aria-describedby="${reasonId}"`);
  });

  it("installs into the reader's pick, enabled and without the reason", () => {
    const html = bar(COFFRE.id);
    expect(installButton(html)).not.toContain('disabled=""');
    expect(html).not.toContain(REASON);
    expect(html).toContain("Espace : Coffre");
  });

  it("needs no pick when one space is the only one: the button is enabled", () => {
    const html = bar(null, [STUDIO]);
    expect(installButton(html)).not.toContain('disabled=""');
    expect(html).not.toContain(REASON);
  });
});
