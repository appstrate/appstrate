// SPDX-License-Identifier: Apache-2.0

/**
 * The team spaces of « Accès »: a row with a verb is a live checkbox reporting its
 * tick, a row without one is locked and says why, a listed space is drawn with its tile, a row
 * notes only the state its tick cannot say, and a removable placement offers « Retirer »,
 * whatever its state, its checkbox locked once marked. « Tous les espaces d'équipe » stands its
 * summary for the list. Rendered as markup, and walked for the handlers.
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
    member: true,
    after: "absent",
    verb: "activate",
    refusal: null,
    write: null,
    removable: false,
    ...overrides,
  };
}

const ROWS = [
  space("spc_live"),
  space("spc_locked", { verb: null, refusal: "notOffered" }),
  space("spc_shared", { after: "awaitingMembers", verb: "share", write: "share" }),
  space("spc_running", { after: "active", verb: "deactivate", removable: true }),
  space("spc_off", { after: "off", verb: "activate", removable: true }),
  space("spc_marked", { after: "absent", verb: "deactivate", write: "remove", removable: true }),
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

  it("ticks a row that runs the package or waits through an offer, not an off or absent one", () => {
    const found = controls({
      rows: (["active", "viaOffer", "off", "absent"] as const).map((after) =>
        space(`spc_${after}`, { after }),
      ),
    });
    const ticked = (after: string) => found.get(`audience-space-spc_${after}`)?.checked;
    expect([ticked("active"), ticked("viaOffer"), ticked("off"), ticked("absent")]).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("locks a row without a verb and says why", () => {
    expect(controls().get("audience-space-spc_locked")?.disabled).toBe(true);
    expect(render(<AudienceSpaceList {...props()} />)).toContain(commonFr["library.notOffered"]);
  });

  it("locks every row while the save runs", () => {
    expect(controls({ disabled: true }).get("audience-space-spc_live")?.disabled).toBe(true);
  });

  it("draws a listed space with its tile, one the listing cannot resolve by name", () => {
    const html = render(
      <AudienceSpaceList
        {...props({
          rows: [space("spc_listed", { name: "Studio", personal: false }), space("spc_far")],
        })}
      />,
    );
    // Each identity tile is a size container.
    expect(html.split("@container").length - 1).toBe(1);
    expect(html).toContain("Studio");
    expect(html).toContain("spc_far");
  });

  const NOTES = [
    "audience.space.awaitingMembers",
    "audience.space.removedOnSave",
    "audience.space.removedOnSave_integration",
  ] as const;
  const noteOf = (row: AudienceSpaceRow, feminine = false) =>
    render(<AudienceSpaceList {...props({ rows: [row], hint: () => "hint", feminine })} />);

  it("notes the state a tick cannot say: waiting for its members, removed on save", () => {
    expect(noteOf(ROWS[2]!)).toContain(settingsFr["audience.space.awaitingMembers"]);
    expect(noteOf(ROWS[5]!)).toContain(settingsFr["audience.space.removedOnSave"]);
  });

  it("agrees the notes in the feminine for an integration", () => {
    expect(noteOf(ROWS[2]!, true)).toContain(settingsFr["audience.space.awaitingMembers"]);
    expect(noteOf(ROWS[5]!, true)).toContain(
      settingsFr["audience.space.removedOnSave_integration"],
    );
  });

  it("gives a locked off row its refusal alone", () => {
    const lockedOff = space("spc_locked_off", {
      after: "off",
      verb: null,
      refusal: "runtimeBound",
    });
    expect(noteOf(lockedOff)).toContain(`>${commonFr["library.runtimeBound"]}<`);
  });

  it("notes nothing on an unticked row, placed or not, and only the hint on a running one", () => {
    const notPlaced = noteOf(ROWS[0]!);
    // « Retirer » says this one is placed; a note would repeat it.
    const offAndPlaced = noteOf(ROWS[4]!);
    const unticked = noteOf(
      space("spc_unticked", { after: "off", verb: "deactivate", write: "deactivate" }),
    );
    const running = noteOf(space("spc_on", { after: "active", verb: "deactivate" }));
    for (const html of [notPlaced, offAndPlaced, unticked, running]) {
      for (const key of NOTES) expect(html).not.toContain(settingsFr[key]);
    }
    for (const html of [notPlaced, offAndPlaced, unticked]) expect(html).not.toContain(">hint<");
    expect(running).toContain(">hint<");
    // The refusal of a locked row is a reason, not a status: it stays.
    expect(noteOf(ROWS[1]!)).toContain(commonFr["library.notOffered"]);
  });

  it("marks the working space « ici » and puts the hint under a space it will run in", () => {
    const html = render(<AudienceSpaceList {...props()} />);
    expect(html).toContain(`>${settingsFr["catalogue.here"]}<`);
    expect(html).toContain("hint-for-running");
  });

  it("offers « Retirer » on a removable placement, running or off, and « Annuler » once marked", () => {
    const marks: [string, boolean][] = [];
    const found = controls({ onMarkRemoval: (id, marked) => marks.push([id, marked]) });
    expect(found.has("audience-remove-spc_live")).toBe(false);
    expect(found.has("audience-remove-spc_running")).toBe(true);
    expect(found.get("audience-space-spc_running")?.disabled).toBe(false);
    // Marked, its tick would be ignored: the checkbox locks until « Annuler ».
    expect(found.get("audience-space-spc_marked")?.disabled).toBe(true);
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
