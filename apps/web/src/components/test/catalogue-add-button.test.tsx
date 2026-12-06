// SPDX-License-Identifier: Apache-2.0

/**
 * The Découvrir card's slot: with a working space it adds there in one click or says « Ajouté »;
 * in « Tous les espaces » it opens « Qui peut utiliser » (the caller's `onOpenAudience`), never a
 * menu of spaces, and counts where the package already runs.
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

const space = (id: string, active: boolean): AddableSpace => ({ id, active });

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
  it("opens « Qui peut utiliser » on a click, never a menu of spaces", () => {
    let opened = 0;
    const root = rootOf(
      props([space("spc_a", false)], null, { onOpenAudience: () => (opened += 1) }),
    );
    (root as { props: { onClick: () => void } }).props.onClick();
    expect(opened).toBe(1);
    // One possible space is no exception: the dialog decides it too.
    const html = slot([space("spc_a", false)], null);
    expect(html).toContain(`</svg>${settingsFr["catalogue.addToMenu"]}<`);
    expect(html).not.toContain('aria-haspopup="menu"');
  });

  it("asks « Ajouter à… » and counts the spaces it already runs in", () => {
    const html = slot([space("spc_a", true), space("spc_b", true), space("spc_c", false)], null);
    expect([...html.matchAll(/<button/g)]).toHaveLength(1);
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).toContain(`</svg>${settingsFr["catalogue.addToMenu"]}<`);
    expect(html).toContain(`<span class="sr-only">${addedCount(2)}</span>`);
  });

  it("says where it runs once nothing is left to add, and still opens the dialog", () => {
    let opened = 0;
    const spaces = [space("spc_a", true), space("spc_b", true)];
    const html = slot(spaces, null);
    expect([...html.matchAll(/<button/g)]).toHaveLength(1);
    expect(html).toContain(addedCount(2));
    expect(html).not.toContain(settingsFr["catalogue.addToMenu"]);
    expect(html).not.toContain('aria-haspopup="menu"');
    const root = rootOf(props(spaces, null, { onOpenAudience: () => (opened += 1) }));
    (root as { props: { onClick: () => void } }).props.onClick();
    expect(opened).toBe(1);
  });

  it("draws the count alone for a reader the dialog is not open to", () => {
    const html = slot([space("spc_a", true), space("spc_b", true)], null, {
      onOpenAudience: undefined,
    });
    expect(html).toContain(addedCount(2));
    expect(html).not.toContain("<button");
  });

  it("draws nothing where it runs nowhere and cannot be added", () => {
    expect(slot([], null)).toBe("");
  });
});
