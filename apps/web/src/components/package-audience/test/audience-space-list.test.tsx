// SPDX-License-Identifier: Apache-2.0

/**
 * The team spaces of « Qui peut utiliser »: a row with a verb is a live checkbox reporting its
 * tick, a row without one is locked and says why, a placement only shared reads as awaiting its
 * members, a placement kept through a narrowed offer reads as active, and a placement left off
 * offers « Retirer ». « Tous les espaces d'équipe » stands its summary for the list. Rendered as
 * markup, and walked for the handlers.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../../test/testid-walker.tsx";
import type { AudienceSpaceRow } from "../../../lib/audience-spaces.ts";
import { AudienceSpaceList } from "../audience-space-list.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const commonFr = (await import("../../../locales/fr/common.json")).default;

function space(id: string, overrides: Partial<AudienceSpaceRow> = {}): AudienceSpaceRow {
  return {
    id,
    name: id,
    icon: null,
    color: null,
    personal: false,
    member: true,
    projected: false,
    active: false,
    keptOff: false,
    verb: "activate",
    refusal: null,
    viaOffer: false,
    home: false,
    placed: false,
    sharedBy: null,
    removable: false,
    removing: false,
    ...overrides,
  };
}

const ROWS = [
  space("spc_live"),
  space("spc_locked", { verb: "none", refusal: "notOffered" }),
  space("spc_shared", { active: true, verb: "share" }),
  space("spc_running", { projected: true, active: true, verb: "deactivate" }),
  space("spc_off", { placed: true, removable: true }),
  space("spc_marked", { placed: true, removable: true, removing: true }),
  space("spc_kept", { active: true, verb: "keep" }),
  space("spc_kept_off", { active: true, verb: "keep", keptOff: true }),
];

type Props = Parameters<typeof AudienceSpaceList>[0];

function props(overrides: Partial<Props> = {}): Props {
  return {
    rows: ROWS,
    hereSpaceId: "spc_live",
    hint: (spaceId) => (spaceId === "spc_running" ? "hint-for-running" : null),
    onToggle: () => {},
    onMarkRemoval: () => {},
    all: false,
    onAllChange: () => {},
    allSummary: "all-summary",
    ...overrides,
  };
}

/** The list's controls by test id, with their props. */
function controls(overrides: Partial<Props> = {}): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(AudienceSpaceList(props(overrides)));
    return null;
  }
  render(<Probe />);
  return items;
}

describe("AudienceSpaceList", () => {
  it("renders a row with a verb as an enabled checkbox that reports the tick", () => {
    const ticks: [string, boolean][] = [];
    const box = controls({ onToggle: (id, next) => ticks.push([id, next]) }).get(
      "audience-space-spc_live",
    );
    expect(box?.disabled).toBe(false);
    (box?.onCheckedChange as (checked: boolean) => void)(true);
    expect(ticks).toEqual([["spc_live", true]]);
  });

  it("locks a row without a verb and says why", () => {
    expect(controls().get("audience-space-spc_locked")?.disabled).toBe(true);
    expect(render(<AudienceSpaceList {...props()} />)).toContain(commonFr["library.notOffered"]);
  });

  it("locks every row while the save runs", () => {
    expect(controls({ disabled: true }).get("audience-space-spc_live")?.disabled).toBe(true);
  });

  it("reads a ticked space the reader may only place it in as awaiting its members", () => {
    expect(render(<AudienceSpaceList {...props()} />)).toContain(
      settingsFr["audience.space.awaitingMembers"],
    );
  });

  it("marks the working space « ici » and puts the hint under a space it will run in", () => {
    const html = render(<AudienceSpaceList {...props()} />);
    expect(html).toContain(`>${settingsFr["catalogue.here"]}<`);
    expect(html).toContain("hint-for-running");
  });

  it("offers « Retirer » on a removable placement, and « Annuler » once marked", () => {
    const marks: [string, boolean][] = [];
    const found = controls({ onMarkRemoval: (id, marked) => marks.push([id, marked]) });
    expect(found.has("audience-remove-spc_live")).toBe(false);
    (found.get("audience-remove-spc_off")?.onClick as () => void)();
    (found.get("audience-remove-spc_marked")?.onClick as () => void)();
    expect(marks).toEqual([
      ["spc_off", true],
      ["spc_marked", false],
    ]);
    const html = render(<AudienceSpaceList {...props()} />);
    expect(html).toContain(`>${commonFr["btn.remove"]}<`);
    expect(html).toContain(`>${commonFr["btn.cancel"]}<`);
  });

  it("reads a space kept through a narrowed offer as active, not awaiting its members", () => {
    const html = render(<AudienceSpaceList {...props({ rows: [ROWS[ROWS.length - 2]!] })} />);
    expect(html).toContain(settingsFr["catalogue.filter.active"]);
    expect(html).not.toContain(settingsFr["audience.space.awaitingMembers"]);
  });

  it("reads a space kept switched off as switched off, with no hint", () => {
    const html = render(
      <AudienceSpaceList
        {...props({ rows: [ROWS[ROWS.length - 1]!], hint: () => "hint-for-kept" })}
      />,
    );
    expect(html).toContain(`>${settingsFr["catalogue.filter.inactive"]}<`);
    expect(html).not.toContain("hint-for-kept");
  });

  it("names the space on « Retirer » and on « Annuler » alike", () => {
    const found = controls();
    expect(found.get("audience-remove-spc_off")?.["aria-label"]).toBe(
      settingsFr["catalogue.revokeFrom"].replace("{{space}}", "spc_off"),
    );
    expect(found.get("audience-remove-spc_marked")?.["aria-label"]).toBe(
      settingsFr["audience.space.undoRemoval"].replace("{{space}}", "spc_marked"),
    );
  });

  it("stands the summary for the list while every team space is reached, and reports unticking it", () => {
    const html = render(<AudienceSpaceList {...props({ all: true })} />);
    expect(html).toContain("all-summary");
    expect(html).not.toContain("audience-space-spc_live");
    const changes: boolean[] = [];
    (
      controls({ all: true, onAllChange: (all) => changes.push(all) }).get("audience-space-all")
        ?.onCheckedChange as (checked: boolean) => void
    )(false);
    expect(changes).toEqual([false]);
  });

  it("offers no « Tous les espaces d'équipe » to a reader who may not change the offer", () => {
    expect(controls({ onAllChange: undefined }).has("audience-space-all")).toBe(false);
  });
});
