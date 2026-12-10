// SPDX-License-Identifier: Apache-2.0

// The editor only reports; the caller owns the state. The team spaces as three modes, the chosen
// list under its mode (tile when listed, name otherwise), its loading state and the owner row.

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../test/testid-walker.tsx";
import { ReachEditor } from "../reach-editor.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof ReachEditor>[0];

const STUDIO = { id: "spc_studio", name: "Studio", personal: false, icon: null, color: null };
const ROWS: Props["team"]["rows"] = [
  {
    space: STUDIO,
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
  team: {
    modes: {
      value: "chosen",
      onChange: () => {},
      own: { label: "Vous uniquement" },
      allHelp: "Aide de l'appelant",
    },
    rows: ROWS,
    onToggle: () => {},
    testId: "pick",
  },
};
const withTeam = (team: Partial<Props["team"]>): Props => ({ team: { ...base.team, ...team } });
type Modes = NonNullable<Props["team"]["modes"]>;
const withModes = (modes: Partial<Modes>, team: Partial<Props["team"]> = {}): Props =>
  withTeam({ ...team, modes: { ...base.team.modes!, ...modes } });
const t = (key: string) => i18n.t(`settings:${key}`);

function controls(props: Props): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(ReachEditor(props));
    return null;
  }
  render(<Probe />);
  return items;
}
const html = (props: Props) => render(<ReachEditor {...props} />);
const id = (key: string) => `data-testid="pick-${key}"`;

describe("ReachEditor team modes", () => {
  it("offers the subject's own reach, « Toute l'organisation » and « Espaces choisis », the caller's sentence under the second", () => {
    const out = html(base);
    for (const label of ["Vous uniquement", t("reach.mode.all"), t("reach.mode.chosen")])
      expect(out).toContain(label);
    expect(out).toContain("Aide de l'appelant");
    expect(out.indexOf("Vous uniquement")).toBeLessThan(out.indexOf(t("reach.mode.all")));
    for (const value of ["own", "all", "chosen"] as const)
      expect(controls(withModes({ value })).get("pick-axis")?.value).toBe(value);
  });

  it("draws the own space's tile by its label, and the listed team spaces under « Toute l'organisation »", () => {
    const tiles = (out: string) => out.split("aria-hidden").length;
    const out = html(withModes({ own: { label: "Studio uniquement", space: STUDIO } }));
    expect(tiles(out)).toBeGreaterThan(
      tiles(html(withModes({ own: { label: "Studio uniquement" } }))),
    );
    expect(out).toContain(id("all-spaces"));
    expect(out.indexOf("Studio uniquement")).toBeLessThan(out.indexOf(id("all-spaces")));
    // A space known by name alone draws no tile; a personal space is no team space.
    const personal = { id: "spc_me", name: "Moi", personal: true, icon: null, color: null };
    const unlisted = withTeam({ rows: [ROWS[1]!, { space: personal, checked: true }] });
    expect(html(unlisted)).not.toContain(id("all-spaces"));
  });

  it("lists the spaces under « Espaces choisis » alone, each in the state its caller gives", () => {
    const out = html(base);
    for (const part of [id("spc_studio"), id("spc_far"), "Studio", "Ailleurs", "Pas d'accès"])
      expect(out).toContain(part);
    expect(out).toContain("row-action");
    const tree = controls(base);
    expect(tree.get("pick-spc_studio")).toMatchObject({ checked: true });
    expect(tree.get("pick-spc_studio")?.disabled).toBeFalsy();
    expect(tree.get("pick-spc_far")).toMatchObject({ checked: false, disabled: true });
    for (const value of ["own", "all"] as const) {
      const hidden = html(withModes({ value }));
      expect(hidden).not.toContain(id("spc_studio"));
      expect(hidden).not.toContain(id("empty"));
    }
  });

  it("reports each mode picked; the caller's save confirms", () => {
    const changes: string[] = [];
    const draft = controls(withModes({ onChange: (mode) => changes.push(mode) }));
    const choose = draft.get("pick-axis")?.onValueChange as (value: string) => void;
    choose("all");
    choose("own");
    expect(changes).toEqual(["all", "own"]);
  });

  it("holds « Espaces choisis » open with nothing ticked: the access still stands as its own", () => {
    let items = new Map<string, TestIdProps>();
    let picked = false;
    // No rows: the walker runs each row's hooks inside the probe, and their count must not grow.
    const props = withModes({ value: "own" }, { rows: [] });
    function Probe() {
      items = elementsByTestId(ReachEditor(props));
      if (!picked) {
        picked = true;
        (items.get("pick-axis")?.onValueChange as (value: string) => void)("chosen");
      }
      return null;
    }
    render(<Probe />);
    expect(items.get("pick-axis")?.value).toBe("chosen");
    expect(items.has("pick-empty")).toBe(true);
  });

  it("locks « Toute l'organisation » for a reader who may not move it, and the way out of it", () => {
    const off = controls(withModes({ value: "own", allLocked: true }));
    expect(off.get("pick-all")?.disabled).toBe(true);
    expect(off.get("pick-own")?.disabled).toBeFalsy();
    expect(off.get("pick-chosen")?.disabled).toBeFalsy();
    const on = controls(withModes({ value: "all", allLocked: true }));
    expect(on.get("pick-own")?.disabled).toBe(true);
    expect(on.get("pick-chosen")?.disabled).toBe(true);
    expect(on.get("pick-all")?.disabled).toBeFalsy();
  });

  it("says why its own reach is out of reach, and leaves it out when there is none", () => {
    const blocked = withModes({ own: { label: "Studio uniquement", blocked: "Pas ici" } });
    expect(controls(blocked).get("pick-own")?.disabled).toBe(true);
    expect(html(blocked)).toContain("Pas ici");
    expect(controls(withModes({ own: undefined })).has("pick-own")).toBe(false);
  });

  it("drops the pointer cursor on modes the reader cannot move", () => {
    expect(html(base)).toContain("cursor-pointer");
    // No rows: theirs carry a pointer of their own.
    const frozen = withModes({ value: "all", onChange: undefined }, { rows: [] });
    expect(html(frozen)).not.toContain("cursor-pointer");
    expect(controls(frozen).get("pick-axis")?.disabled).toBe(true);
  });

  it("names the chosen list and the modes", () => {
    const out = html(base);
    expect(out).toContain(`aria-label="${t("reach.mode.chosen")}"`);
    expect(out).toContain(`aria-label="${t("reach.team.title")}"`);
  });

  it("is the list alone for a caller without modes", () => {
    const tree = controls(withTeam({ modes: undefined }));
    expect(tree.has("pick-axis")).toBe(false);
    expect(tree.has("pick-spc_studio")).toBe(true);
  });

  it("reports each tick and holds every control while disabled", () => {
    const toggles: [string, boolean][] = [];
    const tree = controls(
      withTeam({ onToggle: (space, checked) => toggles.push([space, checked]) }),
    );
    expect(tree.get("pick-spc_studio")?.checked).toBe(true);
    expect(tree.get("pick-spc_far")?.disabled).toBe(true);
    (tree.get("pick-spc_studio")?.onCheckedChange as (v: boolean) => void)(false);
    expect(toggles).toEqual([["spc_studio", false]]);
    const held = controls(withTeam({ disabled: true }));
    for (const key of ["pick-axis", "pick-spc_studio"]) expect(held.get(key)?.disabled).toBe(true);
  });

  it("draws a skeleton, never the empty sentence, while the spaces load", () => {
    const loading = html(withTeam({ rows: [], loading: true }));
    expect(loading).toContain('aria-busy="true"');
    expect(loading).not.toContain(t("reach.team.none"));
    expect(html(withTeam({ rows: [] }))).toContain(t("reach.team.none"));
  });

  it("searches only a long list", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      space: { id: `s${i}`, name: `E${i}` },
      checked: false,
    }));
    expect(html(withTeam({ rows: many }))).toContain(t("reach.team.search"));
    expect(html(base)).not.toContain(t("reach.team.search"));
  });
});

const OWNER = {
  space: { id: "spc_home", name: "Maison", personal: false, icon: null, color: null },
  checked: true,
  disabled: true,
  owner: true,
  description: "Qui modifie",
};

/** The controls once `query` is typed in the search field (a render-phase update). */
function searched(props: Props, query: string): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  let typed = false;
  function Probe() {
    items = elementsByTestId(ReachEditor(props));
    if (!typed) {
      typed = true;
      const search = items.get("pick-search")?.onChange as (e: {
        target: { value: string };
      }) => void;
      search({ target: { value: query } });
    }
    return null;
  }
  render(<Probe />);
  return items;
}

describe("ReachEditor owner row", () => {
  const many = [
    OWNER,
    ...Array.from({ length: 8 }, (_, i) => ({
      space: { id: `s${i}`, name: `E${i}` },
      checked: false,
    })),
  ];

  it("says « Espace propriétaire » under the name, before the caller's line, and keeps the row's own state", () => {
    const out = html(withTeam({ rows: [OWNER, ...ROWS] }));
    expect(out).toContain(t("reach.owner"));
    expect(out.indexOf(t("reach.owner"))).toBeLessThan(out.indexOf("Qui modifie"));
    // The caller's order: the owner first.
    expect(out.indexOf(id("spc_home"))).toBeLessThan(out.indexOf(id("spc_studio")));
    expect(controls(withTeam({ rows: [OWNER] })).get("pick-spc_home")).toMatchObject({
      checked: true,
      disabled: true,
    });
    expect(html(base)).not.toContain(t("reach.owner"));
  });

  it("stays whatever the search, which then says when nothing else matches", () => {
    const one = searched(withTeam({ rows: many }), "e3");
    expect([...one.keys()].filter((key) => /^pick-s\d|^pick-spc/.test(key))).toEqual([
      "pick-spc_home",
      "pick-s3",
    ]);
    expect(one.has("pick-empty")).toBe(false);
    const none = searched(withTeam({ rows: many }), "zzz");
    expect(none.has("pick-spc_home")).toBe(true);
    expect(none.has("pick-s0")).toBe(false);
    expect(none.has("pick-empty")).toBe(true);
  });

  it("is listed under « Espaces choisis » alone, not under « Toute l'organisation » nor its own reach", () => {
    for (const value of ["all", "own"] as const) {
      const keys = [...controls(withModes({ value }, { rows: many })).keys()];
      expect(keys.filter((key) => /^pick-s\d|^pick-spc/.test(key))).toEqual([]);
      expect(keys).not.toContain("pick-search");
      expect(keys).not.toContain("pick-empty");
    }
  });

  it("is no empty list on its own", () => {
    expect(html(withTeam({ rows: [OWNER] }))).not.toContain(t("reach.team.none"));
  });
});
