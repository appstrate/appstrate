// SPDX-License-Identifier: Apache-2.0

/**
 * The team-space axis: « all », with the caller's summary standing for the list, or the ticked
 * spaces, each drawn with its tile when listed and by name otherwise. The picker only reports;
 * the caller owns the state.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { TeamSpacesPicker, type TeamSpaceRow } from "../team-spaces-picker.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof TeamSpacesPicker>[0];

const listed = (id: string, name: string) => ({
  id,
  name,
  personal: false,
  icon: null,
  color: null,
});

const ROWS: TeamSpaceRow[] = [
  { space: listed("spc_studio", "Studio"), checked: true },
  { space: { id: "spc_far", name: "Ailleurs" }, checked: false },
];

const base: Props = {
  rows: ROWS,
  onToggle: () => {},
  all: false,
  onAllChange: () => {},
  allSummary: "Résumé de l'appelant",
  testId: "pick",
};

function PickerProbe({ props, onTree }: { props: Props; onTree: (tree: ReactNode) => void }) {
  onTree(TeamSpacesPicker(props));
  return null;
}

/** The picker's element tree, to reach a control's callbacks. */
function treeOf(props: Props): ReactNode {
  const trees: ReactNode[] = [];
  render(<PickerProbe props={props} onTree={(t) => trees.push(t)} />);
  return trees[0];
}

function propsOf(node: ReactNode, testId: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsOf(child, testId);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (node.props["data-testid"] === testId) return node.props;
  return propsOf(node.props.children as ReactNode, testId);
}

/** Identity tiles drawn: each is a size container. */
const tiles = (html: string) => html.split("@container").length - 1;

describe("TeamSpacesPicker", () => {
  it("replaces the list with the caller's summary while all team spaces are on", () => {
    const html = render(<TeamSpacesPicker {...base} all={true} />);
    expect(html).toContain("Résumé de l'appelant");
    expect(html).toContain(i18n.t("settings:teamSpaces.all"));
    expect(html).not.toContain('data-testid="pick-spc_studio"');
    expect(html).not.toContain("Ailleurs");
    expect(propsOf(treeOf({ ...base, all: true }), "pick-all")?.checked).toBe(true);
  });

  it("lists the rows while off: a listed space with its tile, another by name", () => {
    const html = render(<TeamSpacesPicker {...base} />);
    expect(html).not.toContain("Résumé de l'appelant");
    expect(html).toContain('data-testid="pick-spc_studio"');
    expect(html).toContain('data-testid="pick-spc_far"');
    expect(html).toContain("Studio");
    expect(html).toContain("Ailleurs");
    expect(tiles(html)).toBe(1);
  });

  it("reports each tick and the « all » switch, and holds every control while disabled", () => {
    const toggles: [string, boolean][] = [];
    const alls: boolean[] = [];
    const tree = treeOf({
      ...base,
      onToggle: (id, checked) => toggles.push([id, checked]),
      onAllChange: (all) => alls.push(all),
    });
    const studio = propsOf(tree, "pick-spc_studio")!;
    expect(studio.checked).toBe(true);
    (studio.onCheckedChange as (checked: boolean) => void)(false);
    (propsOf(tree, "pick-spc_far")!.onCheckedChange as (checked: boolean) => void)(true);
    (propsOf(tree, "pick-all")!.onCheckedChange as (checked: boolean) => void)(true);
    expect(toggles).toEqual([
      ["spc_studio", false],
      ["spc_far", true],
    ]);
    expect(alls).toEqual([true]);

    const held = treeOf({ ...base, disabled: true });
    expect(propsOf(held, "pick-all")?.disabled).toBe(true);
    expect(propsOf(held, "pick-spc_studio")?.disabled).toBe(true);
  });

  it("offers no « all » control when the caller cannot change it", () => {
    const html = render(<TeamSpacesPicker {...base} onAllChange={undefined} />);
    expect(html).not.toContain('data-testid="pick-all"');
    expect(html).not.toContain(i18n.t("settings:teamSpaces.allHelp"));
    expect(html).toContain('data-testid="pick-spc_studio"');
  });

  it("draws a row's description, action and own lock", () => {
    const rows: TeamSpaceRow[] = [
      {
        space: listed("spc_studio", "Studio"),
        checked: false,
        disabled: true,
        description: "Pas d'accès",
        action: <button data-testid="row-action">Retirer</button>,
      },
    ];
    const html = render(<TeamSpacesPicker {...base} rows={rows} />);
    expect(html).toContain("Pas d'accès");
    expect(html).toContain('data-testid="row-action"');
    expect(propsOf(treeOf({ ...base, rows }), "pick-spc_studio")?.disabled).toBe(true);
  });

  it("searches only a long list", () => {
    const search = i18n.t("settings:teamSpaces.search");
    expect(render(<TeamSpacesPicker {...base} />)).not.toContain(search);
    const many = Array.from({ length: 8 }, (_, i) => ({
      space: listed(`spc_${i}`, `Espace ${i}`),
      checked: false,
    }));
    expect(render(<TeamSpacesPicker {...base} rows={many} />)).toContain(search);
  });

  it("says so when there is no space to list", () => {
    expect(render(<TeamSpacesPicker {...base} rows={[]} />)).toContain(
      i18n.t("settings:viewAs.noSpace"),
    );
  });
});
