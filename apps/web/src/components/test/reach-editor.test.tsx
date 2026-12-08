// SPDX-License-Identifier: Apache-2.0

// The editor only reports; the caller owns the state. Personal axis as one checkbox, team axis as a radio, the
// chosen list (tile when listed, name otherwise), its loading state and the owner row of each section.

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../test/testid-walker.tsx";
import { ReachEditor } from "../reach-editor.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof ReachEditor>[0];

const ROWS: Props["team"]["rows"] = [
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
  team: {
    all: false,
    onAllChange: () => {},
    allHelp: "Aide de l'appelant",
    rows: ROWS,
    onToggle: () => {},
    testId: "pick",
  },
};
const withTeam = (team: Partial<Props["team"]>): Props => ({ team: { ...base.team, ...team } });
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

describe("ReachEditor team axis", () => {
  it("offers « all » and « only the chosen », with the caller's sentence under « all »", () => {
    const out = html(base);
    expect(out).toContain(t("reach.team.all"));
    expect(out).toContain(t("reach.team.chosen"));
    expect(out).toContain("Aide de l'appelant");
    expect(controls(base).get("pick-axis")?.value).toBe("chosen");
    expect(controls(withTeam({ all: true })).get("pick-axis")?.value).toBe("all");
  });

  it("lists the rows whatever the axis, each in the state its caller gives", () => {
    for (const all of [false, true]) {
      const out = html(withTeam({ all }));
      for (const part of [id("spc_studio"), id("spc_far"), "Studio", "Ailleurs", "Pas d'accès"])
        expect(out).toContain(part);
      expect(out).toContain("row-action");
      const tree = controls(withTeam({ all }));
      expect(tree.get("pick-spc_studio")).toMatchObject({ checked: true });
      expect(tree.get("pick-spc_studio")?.disabled).toBeFalsy();
      expect(tree.get("pick-spc_far")).toMatchObject({ checked: false, disabled: true });
    }
  });

  it("reports either side at once: the caller's save confirms", () => {
    const changes: boolean[] = [];
    const draft = controls(withTeam({ onAllChange: (all) => changes.push(all) }));
    const choose = draft.get("pick-axis")?.onValueChange as (value: string) => void;
    choose("all");
    choose("chosen");
    expect(changes).toEqual([true, false]);
  });

  it("drops the pointer cursor on an axis the reader cannot move", () => {
    expect(html(base)).toContain("cursor-pointer");
    // No rows: theirs carry a pointer of their own.
    const frozen = withTeam({ all: true, onAllChange: undefined, rows: [] });
    expect(html(frozen)).not.toContain("cursor-pointer");
  });

  it("names the chosen list and, without a title, the axis", () => {
    const out = html(base);
    expect(out).toContain(`aria-label="${t("reach.team.chosen")}"`);
    expect(out).toContain(`aria-label="${t("reach.team.title")}"`);
  });

  it("shows where the axis stands, frozen, for a reader who may not change it; nothing when it is off", () => {
    const frozen = controls(withTeam({ all: true, onAllChange: undefined }));
    expect(frozen.get("pick-axis")?.disabled).toBe(true);
    expect(controls(withTeam({ onAllChange: undefined })).has("pick-axis")).toBe(false);
    expect(html(withTeam({ onAllChange: undefined }))).toContain(id("spc_studio"));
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

  it("opens the list under « every team space », with its search", () => {
    const keys = [...controls(withTeam({ all: true, rows: many })).keys()];
    expect(keys.filter((key) => /^pick-s\d|^pick-spc/.test(key))).toEqual([
      "pick-spc_home",
      ...many.slice(1).map((row) => `pick-${row.space.id}`),
    ]);
    expect(keys).toContain("pick-search");
    expect(keys).not.toContain("pick-empty");
    expect(html(withTeam({ all: true, rows: [] }))).toContain(t("reach.team.none"));
  });

  it("is no empty list on its own", () => {
    expect(html(withTeam({ rows: [OWNER] }))).not.toContain(t("reach.team.none"));
  });
});

describe("ReachEditor personal axis", () => {
  const personal: NonNullable<Props["personal"]> = {
    title: "Espaces perso",
    label: "Tous les perso",
    value: false,
    onChange: () => {},
    help: "Aide perso",
    testId: "perso",
  };

  it("is one labelled checkbox that carries the test id, with the sentence under it", () => {
    const out = html({ ...base, personal });
    for (const part of ["Espaces perso", "Tous les perso", "Aide perso", 'type="button"'])
      if (part !== 'type="button"') expect(out).toContain(part);
    const found = controls({ ...base, personal }).get("perso");
    expect(found?.checked).toBe(false);
    expect(found?.disabled).toBeFalsy();
    expect(
      controls({ ...base, personal: { ...personal, value: true } }).get("perso")?.checked,
    ).toBe(true);
  });

  it("reports the tick as a boolean", () => {
    const changes: boolean[] = [];
    const found = controls({
      ...base,
      personal: { ...personal, onChange: (v) => changes.push(v) },
    });
    (found.get("perso")?.onCheckedChange as (v: boolean) => void)(true);
    expect(changes).toEqual([true]);
  });

  it("is absent for a subject without one", () => {
    expect(html(base)).not.toContain('data-testid="perso"');
  });

  it("draws the personal owner row under the checkbox, read-only, whatever the axis", () => {
    const owner = {
      space: { id: "spc_me", name: "Moi", personal: true, icon: null, color: null },
      checked: true,
      owner: true,
    };
    for (const value of [false, true]) {
      const props = { ...base, personal: { ...personal, value, owner } };
      expect(html(props)).toContain(t("reach.owner"));
      expect(controls(props).get("perso-spc_me")).toMatchObject({ checked: true, disabled: true });
    }
    expect(html({ ...base, personal })).not.toContain(t("reach.owner"));
  });

  it("is frozen without a handler, or when blocked, and says why", () => {
    expect(
      controls({ ...base, personal: { ...personal, onChange: undefined } }).get("perso")?.disabled,
    ).toBe(true);
    const blocked = { ...base, personal: { ...personal, blocked: { reason: "Parce que" } } };
    expect(html(blocked)).toContain("Parce que");
    expect(controls(blocked).get("perso")?.disabled).toBe(true);
  });
});
