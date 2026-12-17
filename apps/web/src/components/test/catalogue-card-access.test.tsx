// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card's footer control: « Gérer l'accès… », checked when the package runs in a space;
 * the check alone for a reader the dialog is not open to; nothing when neither.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueCardAccess } = await import("../catalogue-card-access.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

type Props = Parameters<typeof CatalogueCardAccess>[0];

const MANAGE = settingsFr["packages.access"];
const ACTIVE = settingsFr["catalogue.activeSomewhere"];

const slot = (props: Props) => render(<CatalogueCardAccess {...props} />);

/** The control's click handler, to fire it without a DOM. */
function clickOf(props: Props) {
  let onClick: (() => void) | undefined;
  function Probe() {
    onClick = (CatalogueCardAccess(props) as { props: { onClick: () => void } }).props.onClick;
    return null;
  }
  render(<Probe />);
  return onClick!;
}

describe("a Découvrir card's footer control", () => {
  it("draws a single « Gérer l'accès… » control", () => {
    for (const active of [true, false]) {
      const html = slot({ active, onOpenAudience: () => {} });
      expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).toContain(MANAGE);
    }
  });

  it("opens « Accès » on a click", () => {
    let opened = 0;
    clickOf({ active: false, onOpenAudience: () => (opened += 1) })();
    expect(opened).toBe(1);
  });

  it("checks it when it runs in at least one space, and says nothing else", () => {
    const on = slot({ active: true, onOpenAudience: () => {} });
    expect(on).toContain("text-success");
    expect(on.replace(/<[^>]*>/g, "")).toBe(MANAGE + ACTIVE);
    const off = slot({ active: false, onOpenAudience: () => {} });
    expect(off).not.toContain(ACTIVE);
    expect(off).not.toContain("text-success");
  });

  it("draws the check alone for a reader the dialog is not open to, else nothing", () => {
    const html = slot({ active: true });
    expect(html).toContain(ACTIVE);
    expect(html).not.toContain("<button");
    expect(slot({ active: false })).toBe("");
  });
});
