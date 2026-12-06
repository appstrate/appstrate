// SPDX-License-Identifier: Apache-2.0

/**
 * The Découvrir card's slot: with a working space it adds there in one click or says « Ajouté »;
 * in « Tous les espaces » « Gérer l'accès… » opens « Accès » (the caller's `onOpenAudience`), never
 * a menu of spaces, beside the team spaces it runs in: their count, or « Toutes » for every one.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { installFakeStorage } from "../../test/fake-storage.ts";
import type { AddableSpace } from "../catalogue-add-button.tsx";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { CatalogueAddButton } = await import("../catalogue-add-button.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;
const commonFr = (await import("../../locales/fr/common.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const space = (id: string, active: boolean, personal = false): AddableSpace => ({
  id,
  active,
  personal,
});

type Props = Parameters<typeof CatalogueAddButton>[0];

const props = (
  spaces: AddableSpace[],
  workingSpaceId: string | null,
  overrides: Partial<Props> = {},
): Props => ({
  spaces,
  workingSpaceId,
  busy: false,
  onAdd: () => {},
  onOpenAudience: () => {},
  everyTeamSpace: false,
  ...overrides,
});

const slot = (spaces: AddableSpace[], workingSpaceId: string | null, overrides?: Partial<Props>) =>
  render(<CatalogueAddButton {...props(spaces, workingSpaceId, overrides)} />);

/** The slot's root element, to reach its click. */
function rootOf(p: Props): ReactNode {
  let root: ReactNode = null;
  function Probe() {
    root = CatalogueAddButton(p);
    return null;
  }
  render(<Probe />);
  return root;
}

const add = commonFr["btn.add"];
const added = settingsFr["catalogue.added"];
const addedCount = (count: number) =>
  settingsFr[count === 1 ? "catalogue.addedCount_one" : "catalogue.addedCount_other"].replace(
    "{{count}}",
    String(count),
  );

describe("with a working space", () => {
  it("draws one plain « Ajouter » button, naming no space and opening no menu", () => {
    const html = slot([space("spc_a", false), space("spc_b", true)], "spc_a");
    expect(html).toContain(`</svg>${add}</button>`);
    expect([...html.matchAll(/<button/g)]).toHaveLength(1);
    expect(html).not.toContain('disabled=""');
    // Beta runs it, but the working space is the context: nothing counts elsewhere.
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).not.toContain(added);
  });

  it("adds to the working space on a click", () => {
    const adds: string[] = [];
    const root = rootOf(props([space("spc_a", false)], "spc_a", { onAdd: (id) => adds.push(id) }));
    expect(isValidElement<{ onClick: () => void }>(root)).toBe(true);
    (root as { props: { onClick: () => void } }).props.onClick();
    expect(adds).toEqual(["spc_a"]);
  });

  it("holds the button while an add is in flight", () => {
    const html = slot([space("spc_a", false)], "spc_a", { busy: true });
    expect(html).toMatch(/<button[^>]*disabled=""/);
  });

  it("says « Ajouté » where it runs, as a state and not a control", () => {
    const html = slot([space("spc_a", true), space("spc_b", false)], "spc_a");
    expect(html).toContain(`</svg>${added}</div>`);
    expect(html).not.toContain("<button");
  });

  it("draws nothing where the reader may not add it in the working space, though another space may", () => {
    expect(slot([space("spc_b", false)], "spc_a")).toBe("");
  });
});

describe("in « Tous les espaces »", () => {
  const manage = settingsFr["packages.share"];

  it("opens « Accès » under « Gérer l'accès… » on a click, never a menu of spaces", () => {
    let opened = 0;
    const root = rootOf(
      props([space("spc_a", false)], null, { onOpenAudience: () => (opened += 1) }),
    );
    (root as { props: { onClick: () => void } }).props.onClick();
    expect(opened).toBe(1);
    const html = slot([space("spc_a", false)], null);
    expect(html).toContain(`>${manage}</button>`);
    expect(html).not.toContain('aria-haspopup="menu"');
  });

  it("counts the team spaces it runs in, as the dialog ticks them, never the personal one", () => {
    const html = slot(
      [
        space("spc_a", true),
        space("spc_b", true),
        space("spc_c", false),
        space("spc_me", true, true),
      ],
      null,
    );
    expect([...html.matchAll(/<button/g)]).toHaveLength(1);
    expect(html).toContain(manage);
    expect(html).toContain(`<span class="sr-only">${addedCount(2)}</span>`);
  });

  it("keeps one button once nothing is left to add", () => {
    const html = slot([space("spc_a", true), space("spc_b", true)], null);
    expect([...html.matchAll(/<button/g)]).toHaveLength(1);
    expect(html).toContain(manage);
    expect(html).toContain(addedCount(2));
  });

  it("says « Toutes » where it runs in every team space, those created later included", () => {
    const html = slot([space("spc_a", true), space("spc_b", false)], null, {
      everyTeamSpace: true,
    });
    expect(html).toContain(`</svg>${settingsFr["catalogue.allTeamsShort"]}</span>`);
    expect(html).toContain(`<span class="sr-only">${settingsFr["catalogue.addedAllTeams"]}</span>`);
  });

  it("draws no state where it runs in no team space, its personal reach left to the dialog", () => {
    const html = slot([space("spc_me", true, true), space("spc_a", false)], null);
    expect(html).toContain(`>${manage}</button>`);
    expect(html).not.toContain("sr-only");
  });

  it("draws the state alone for a reader the dialog is not open to", () => {
    const none = { onOpenAudience: undefined };
    const html = slot([space("spc_a", true), space("spc_b", true)], null, none);
    expect(html).toContain(addedCount(2));
    expect(html).not.toContain("<button");
    expect(slot([space("spc_a", false)], null, { ...none, everyTeamSpace: true })).toContain(
      settingsFr["catalogue.addedAllTeams"],
    );
    expect(slot([space("spc_me", true, true)], null, none)).toBe("");
  });
});
