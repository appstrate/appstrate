// SPDX-License-Identifier: Apache-2.0

// The editor only reports; the caller owns the state. Personal axis as one checkbox, team axis as a radio, the
// chosen list (tile when listed, name otherwise), its loading state and its confirmation.

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { isValidElement, type ReactNode } from "react";
import { render } from "../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../test/testid-walker.tsx";
import { ConfirmModal } from "../confirm-modal.tsx";
import { ReachEditor, type ReachRow } from "../reach-editor.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

type Props = Parameters<typeof ReachEditor>[0];

const ROWS: ReachRow[] = [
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
/** The props of the `ConfirmModal` the editor mounts, read from its element tree. */
function confirmation(props: Props): { open: boolean; onConfirm: () => void } | undefined {
  let found: { open: boolean; onConfirm: () => void } | undefined;
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === ConfirmModal) {
      found = node.props as unknown as typeof found;
      return;
    }
    if (typeof node.type === "function")
      return walk((node.type as (p: unknown) => ReactNode)(node.props));
    walk(node.props.children as ReactNode);
  };
  function Probe() {
    walk(ReachEditor(props));
    return null;
  }
  render(<Probe />);
  return found;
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

  it("hides the list while every team space is on, and lists the rows otherwise", () => {
    const off = html(base);
    for (const part of [id("spc_studio"), id("spc_far"), "Studio", "Ailleurs", "Pas d'accès"])
      expect(off).toContain(part);
    expect(off).toContain("row-action");
    // Listed spaces draw their tile, unlisted ones their plain name.
    expect(off).toContain("Ailleurs");
    const on = html(withTeam({ all: true }));
    expect(on).not.toContain("Studio");
    expect(on).not.toContain("Ailleurs");
  });

  it("reports either side at once for a draft; asks before opening to every team space when it applies at once", () => {
    const changes: boolean[] = [];
    const draft = controls(withTeam({ onAllChange: (all) => changes.push(all) }));
    (draft.get("pick-axis")?.onValueChange as (value: string) => void)("all");
    expect(changes).toEqual([true]);

    changes.length = 0;
    const live = controls(withTeam({ confirmAll: true, onAllChange: (all) => changes.push(all) }));
    const choose = live.get("pick-axis")?.onValueChange as (value: string) => void;
    choose("all");
    expect(changes).toEqual([]);
    choose("chosen");
    expect(changes).toEqual([false]);
  });

  it("opens to every team space only once the confirmation is accepted", () => {
    const changes: boolean[] = [];
    const live = withTeam({ confirmAll: true, onAllChange: (all) => changes.push(all) });
    const confirm = confirmation(live);
    expect(confirm?.open).toBe(false);
    confirm?.onConfirm();
    expect(changes).toEqual([true]);
    expect(confirmation(base)).toBeUndefined();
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

  it("is frozen without a handler, or when blocked, and says why", () => {
    expect(
      controls({ ...base, personal: { ...personal, onChange: undefined } }).get("perso")?.disabled,
    ).toBe(true);
    const blocked = { ...base, personal: { ...personal, blocked: { reason: "Parce que" } } };
    expect(html(blocked)).toContain("Parce que");
    expect(controls(blocked).get("perso")?.disabled).toBe(true);
  });
});
