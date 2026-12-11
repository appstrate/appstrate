// SPDX-License-Identifier: Apache-2.0

/**
 * The Découvrir card's slot: with a working space it adds there in one click or says « Ajouté »;
 * in « Tous les espaces » « Gérer l'accès… » opens « Accès », checked when it runs in a space.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueAddButton } = await import("../catalogue-add-button.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;
const commonFr = (await import("../../locales/fr/common.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

type Props = Parameters<typeof CatalogueAddButton>[0];

const slot = (state: Props["state"], overrides: Partial<Props> = {}) =>
  render(
    <CatalogueAddButton
      state={state}
      busy={false}
      onAdd={() => {}}
      onOpenAudience={() => {}}
      {...overrides}
    />,
  );

/** The slot's root element, to reach its click handler. */
function clickOf(props: Props) {
  let onClick: (() => void) | undefined;
  function Probe() {
    onClick = (CatalogueAddButton(props) as { props: { onClick: () => void } }).props.onClick;
    return null;
  }
  render(<Probe />);
  return onClick!;
}

const add = commonFr["btn.add"];
const added = settingsFr["catalogue.added"];
const manage = settingsFr["packages.access"];

describe("with a working space", () => {
  it("adds on a click, and holds the button while an add is in flight", () => {
    let adds = 0;
    const props = { state: { space: "addable" } as const, busy: false, onAdd: () => (adds += 1) };
    expect(slot(props.state)).toContain(add);
    clickOf(props)();
    expect(adds).toBe(1);
    expect(slot(props.state, { busy: true })).toMatch(/<button[^>]*disabled=""/);
  });

  it("says « Ajouté » where it runs, as a state and not a control", () => {
    const html = slot({ space: "added" });
    expect(html).toContain(added);
    expect(html).not.toContain("<button");
  });

  it("draws nothing where the reader may not add it", () => {
    expect(slot({ space: null })).toBe("");
  });
});

describe("in « Tous les espaces »", () => {
  const ACTIVE = settingsFr["catalogue.activeSomewhere"];

  it("opens « Accès » on a click", () => {
    let opened = 0;
    const props = {
      state: { active: false } as const,
      busy: false,
      onAdd: () => {},
      onOpenAudience: () => (opened += 1),
    };
    expect(slot(props.state)).toContain(manage);
    clickOf(props)();
    expect(opened).toBe(1);
  });

  it("checks it when it runs in at least one space, and says nothing else", () => {
    const on = slot({ active: true });
    expect(on).toContain(ACTIVE);
    expect(on).toContain("text-success");
    expect(on.replace(/<[^>]*>/g, "")).toBe(manage + ACTIVE);
  });

  it("draws no check where it runs nowhere", () => {
    const off = slot({ active: false });
    expect(off).not.toContain(ACTIVE);
    expect(off).not.toContain("text-success");
  });

  it("draws the check alone for a reader the dialog is not open to", () => {
    const none = { onOpenAudience: undefined };
    const html = slot({ active: true }, none);
    expect(html).toContain(ACTIVE);
    expect(html).not.toContain("<button");
    expect(slot({ active: false }, none)).toBe("");
  });
});
