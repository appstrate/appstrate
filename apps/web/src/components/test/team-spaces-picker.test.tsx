// SPDX-License-Identifier: Apache-2.0
// « All » with the caller's summary standing for the list, or the ticked spaces (tile when listed,
// name otherwise). The picker only reports; the caller owns the state.
import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../test/testid-walker.tsx";
import { TeamSpacesPicker, type TeamSpaceRow } from "../team-spaces-picker.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof TeamSpacesPicker>[0];

const ROWS: TeamSpaceRow[] = [
  {
    space: { id: "spc_studio", name: "Studio", personal: false, icon: null, color: null },
    checked: true,
  },
  {
    space: { id: "spc_far", name: "Ailleurs" },
    checked: false,
    disabled: true,
    description: "Pas d'accès",
    action: <button data-testid="row-action">Retirer</button>,
  },
];
const base: Props = {
  rows: ROWS,
  onToggle: () => {},
  all: false,
  onAllChange: () => {},
  allSummary: "Résumé de l'appelant",
  testId: "pick",
};
const t = (key: string) => i18n.t(`settings:${key}`);
/** Each spec must be in the html, or absent when prefixed with « ! ». */
const see = (html: string, ...specs: string[]) => {
  for (const spec of specs) {
    if (spec.startsWith("!")) expect(html).not.toContain(spec.slice(1));
    else expect(html).toContain(spec);
  }
};

function controls(props: Props): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(TeamSpacesPicker(props));
    return null;
  }
  render(<Probe />);
  return items;
}
const change = (c: TestIdProps | undefined, value: boolean) =>
  (c?.onCheckedChange as (v: boolean) => void)(value);

const SUMMARY = "Résumé de l'appelant";
const id = (key: string) => `data-testid="pick-${key}"`;

describe("TeamSpacesPicker", () => {
  it("replaces the list with the caller's summary while all team spaces are on", () => {
    see(
      render(<TeamSpacesPicker {...base} all />),
      SUMMARY,
      t("teamSpaces.all"),
      "!Studio",
      "!Ailleurs",
    );
    expect(controls({ ...base, all: true }).get("pick-all")?.checked).toBe(true);
  });

  it("lists the rows while off: a listed space with its tile, another by name, with description, action and own lock", () => {
    const html = render(<TeamSpacesPicker {...base} />);
    see(html, id("spc_studio"), id("spc_far"), "Studio", "Ailleurs", "Pas d'accès", "row-action");
    see(html, `!${SUMMARY}`);
    expect(html.split("@container").length - 1).toBe(1);
    expect(controls(base).get("pick-spc_far")?.disabled).toBe(true);
  });

  it("reports each tick and the « all » switch, and holds every control while disabled", () => {
    const toggles: [string, boolean][] = [];
    const alls: boolean[] = [];
    const tree = controls({
      ...base,
      onToggle: (space, checked) => toggles.push([space, checked]),
      onAllChange: (all) => alls.push(all),
    });
    expect(tree.get("pick-spc_studio")?.checked).toBe(true);
    change(tree.get("pick-spc_studio"), false);
    change(tree.get("pick-spc_far"), true);
    change(tree.get("pick-all"), true);
    expect(toggles).toEqual([
      ["spc_studio", false],
      ["spc_far", true],
    ]);
    expect(alls).toEqual([true]);
    const held = controls({ ...base, disabled: true });
    for (const key of ["pick-all", "pick-spc_studio"]) expect(held.get(key)?.disabled).toBe(true);
  });

  it("offers no « all » control when the caller cannot change it", () => {
    see(
      render(<TeamSpacesPicker {...base} onAllChange={undefined} />),
      id("spc_studio"),
      `!${id("all")}`,
      `!${t("teamSpaces.allHelp")}`,
    );
  });

  it("searches only a long list, and says so when there is nothing to list", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      space: { id: `s${i}`, name: `E${i}` },
      checked: false,
    }));
    see(render(<TeamSpacesPicker {...base} rows={many} />), t("teamSpaces.search"));
    see(render(<TeamSpacesPicker {...base} />), `!${t("teamSpaces.search")}`);
    see(render(<TeamSpacesPicker {...base} rows={[]} />), t("teamSpaces.none"));
  });
});
