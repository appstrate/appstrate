// SPDX-License-Identifier: Apache-2.0

/**
 * The Découvrir card's slot: with a working space it adds there in one click or says « Ajouté »;
 * in « Tous les espaces » « Gérer l'accès… » opens « Accès », beside the team spaces it runs in.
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
  it("opens « Accès » on a click", () => {
    let opened = 0;
    const props = {
      state: { reach: 0 } as const,
      busy: false,
      onAdd: () => {},
      onOpenAudience: () => (opened += 1),
    };
    expect(slot(props.state)).toContain(manage);
    clickOf(props)();
    expect(opened).toBe(1);
  });

  it("states how many team spaces run it, or « Toutes »", () => {
    expect(slot({ reach: 2 })).toContain(
      settingsFr["catalogue.addedCount_other"].replace("{{count}}", "2"),
    );
    const all = slot({ reach: "all" });
    expect(all).toContain(settingsFr["catalogue.allTeamsShort"]);
    expect(all).toContain(settingsFr["catalogue.addedAllTeams"]);
  });

  it("states no reach where it runs in no team space", () => {
    expect(slot({ reach: 0 })).not.toContain("sr-only");
  });

  it("draws the state alone for a reader the dialog is not open to", () => {
    const none = { onOpenAudience: undefined };
    const html = slot({ reach: 2 }, none);
    expect(html).toContain(settingsFr["catalogue.addedCount_other"].replace("{{count}}", "2"));
    expect(html).not.toContain("<button");
    expect(slot({ reach: "all" }, none)).toContain(settingsFr["catalogue.addedAllTeams"]);
    expect(slot({ reach: 0 }, none)).toBe("");
  });
});
