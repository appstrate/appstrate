// SPDX-License-Identifier: Apache-2.0

/**
 * The table's « Installer la sélection »: a plain button with no picker and no reason beside it;
 * the space is asked at the click.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueBulkActivate } = await import("../catalogue-bulk-activate.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

/** The install button's opening tag. */
const installButton = (html: string) =>
  html.match(/<button[^>]*>(?:(?!<\/button>).)*Installer/)?.[0];

describe("« Installer la sélection »", () => {
  it("is one enabled button carrying the count, with no space picker", () => {
    const html = render(<CatalogueBulkActivate count={2} pending={false} onActivate={() => {}} />);
    expect(installButton(html)).not.toContain('disabled=""');
    expect(html).toContain("Installer la sélection (2)");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("Espace");
  });

  it("is disabled when no ticked row switches on anywhere", () => {
    const html = render(<CatalogueBulkActivate count={0} pending={false} onActivate={() => {}} />);
    expect(installButton(html)).toContain('disabled=""');
  });
});
