// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  audiencePlan,
  audienceSpaceRows,
  narrowingWarnings,
  type AudienceInput,
  type AudienceSpace,
} from "../audience-spaces.ts";
import type { LibraryPackageItem, LibraryPlacement, OrgOffer } from "../../hooks/use-library.ts";

const space = (id: string): AudienceSpace => ({
  id,
  name: id,
  icon: null,
  color: null,
  member: true,
});
const ON = space("spc_on");
const OFF = space("spc_off");
const NEW = space("spc_new");
const SPACES = [ON, OFF, NEW];

const ADMINS_TEAMS: OrgOffer = { personal_spaces: "admins", all_team_spaces: true };
const ADMINS: OrgOffer = { personal_spaces: "admins", all_team_spaces: false };
const TEAMS: OrgOffer = { personal_spaces: "none", all_team_spaces: true };
const ALLOWED = { activate: "allowed", deactivate: "allowed" } as const;

const at = (
  spaceId: string,
  via: LibraryPlacement["via"],
  state: LibraryPlacement["state"],
): LibraryPlacement => ({ space_id: spaceId, via, state, shared_by: null });

function pkg(overrides: Partial<LibraryPackageItem> = {}): LibraryPackageItem {
  return {
    id: "@acme/notes",
    type: "skill",
    source: "local",
    name: "Notes",
    description: "",
    home_space_id: "spc_home",
    home_writable: true,
    home_deletable: true,
    home_shareable: true,
    org_offer: null,
    org_offerable: true,
    active_by_default: false,
    placements: [],
    activation: SPACES.map((entry) => ({ spaceId: entry.id, ...ALLOWED })),
    ...overrides,
  };
}

/** Offered to every team space: ON runs it through the offer, OFF switched it off. */
const offeredToTeams = (offer: OrgOffer = ADMINS_TEAMS) =>
  pkg({
    org_offer: offer,
    placements: [at(ON.id, "organization", "active"), at(OFF.id, "organization", "inactive")],
  });

const input = (overrides: Partial<AudienceInput> = {}): AudienceInput => ({
  choice: null,
  ticks: {},
  removals: new Set(),
  workingSpaceId: null,
  ...overrides,
});

const afterOf = (row: LibraryPackageItem, next: OrgOffer, more: Partial<AudienceInput> = {}) =>
  Object.fromEntries(
    audiencePlan(row, SPACES, input({ choice: next, ...more })).rows.map((entry) => [
      entry.id,
      entry.after,
    ]),
  );

describe("the team spaces' rows", () => {
  it("puts the working space first", () => {
    const rows = audienceSpaceRows(pkg(), SPACES, ADMINS, {}, new Set(), NEW.id);
    expect(rows.map((entry) => entry.id)).toEqual([NEW.id, ON.id, OFF.id]);
  });

  it("shows what the chosen offer leaves before it is saved", () => {
    expect(afterOf(offeredToTeams(), ADMINS_TEAMS)).toEqual({
      spc_on: "viaOffer",
      spc_off: "off",
      spc_new: "viaOffer",
    });
    expect(afterOf(pkg(), TEAMS)).toEqual({
      spc_on: "viaOffer",
      spc_off: "viaOffer",
      spc_new: "viaOffer",
    });
  });

  it("switches a ticked space on, or places it for its members where the reader may only share", () => {
    expect(afterOf(pkg(), ADMINS, { ticks: { spc_new: true } }).spc_new).toBe("active");
    const shareOnly = pkg({ activation: [] });
    // Until the save: once written, the placement reads « off » like any inactive one.
    expect(afterOf(shareOnly, ADMINS, { ticks: { spc_new: true } }).spc_new).toBe(
      "awaitingMembers",
    );
    expect(afterOf(shareOnly, ADMINS).spc_new).toBe("absent");
  });

  it("locks a space the reader may not change, says why, and ignores its tick", () => {
    const locked = pkg({
      home_shareable: false,
      activation: [{ spaceId: NEW.id, activate: "forbidden", deactivate: "forbidden" }],
    });
    const plan = audiencePlan(locked, SPACES, input({ choice: ADMINS, ticks: { spc_new: true } }));
    const row = plan.rows.find((entry) => entry.id === NEW.id)!;
    expect(row).toMatchObject({ verb: null, refusal: "activate", after: "absent" });
    expect(plan.steps).toEqual([{ kind: "offer", offer: ADMINS }]);
  });
});

describe("unticking a space, and « Retirer »", () => {
  const rowOf = (
    standing: LibraryPackageItem,
    spaceId: string,
    {
      next = ADMINS,
      ticks = {},
      removals = new Set<string>(),
    }: {
      next?: OrgOffer;
      ticks?: Record<string, boolean>;
      removals?: Set<string>;
    } = {},
  ) =>
    audienceSpaceRows(standing, SPACES, next, ticks, removals).find(
      (entry) => entry.id === spaceId,
    )!;
  const sharedOn = pkg({ placements: [at(ON.id, "shared", "active")] });
  const noDeactivate = (overrides: Partial<LibraryPackageItem> = {}) =>
    pkg({
      placements: [at(ON.id, "shared", "active")],
      activation: [{ spaceId: ON.id, activate: "allowed", deactivate: "forbidden" }],
      ...overrides,
    });

  it("switches a shared running placement off, keeping it, instead of taking it away", () => {
    expect(rowOf(sharedOn, ON.id, { ticks: { spc_on: false } })).toMatchObject({
      verb: "deactivate",
      write: "deactivate",
      after: "off",
      removable: true,
    });
  });

  it("locks the tick of a placement the reader may not switch off, and ignores it", () => {
    const row = rowOf(noDeactivate({ home_shareable: false }), ON.id, { ticks: { spc_on: false } });
    expect(row).toMatchObject({
      verb: null,
      refusal: "deactivate",
      write: null,
      after: "active",
      removable: false,
    });
  });

  it("still lets the sharer take away a placement they may not switch off", () => {
    expect(rowOf(noDeactivate(), ON.id)).toMatchObject({ verb: null, removable: true });
  });

  it("offers « Retirer » on a running placement, and the removal wins over its tick", () => {
    expect(rowOf(sharedOn, ON.id).removable).toBe(true);
    expect(
      rowOf(sharedOn, ON.id, { ticks: { spc_on: false }, removals: new Set([ON.id]) }),
    ).toMatchObject({ write: "remove", after: "absent" });
  });

  it("offers no « Retirer » where the offer reaches every team space", () => {
    expect(rowOf(sharedOn, ON.id, { next: TEAMS }).removable).toBe(false);
  });

  it("shows a saved share as off, locked with its refusal for a reader who may not switch it on", () => {
    const placedForMembers = pkg({
      placements: [at(NEW.id, "shared", "inactive")],
      activation: [{ spaceId: NEW.id, activate: "forbidden", deactivate: "allowed" }],
    });
    for (const tick of [true, false]) {
      expect(rowOf(placedForMembers, NEW.id, { ticks: { spc_new: tick } })).toMatchObject({
        after: "off",
        verb: null,
        refusal: "activate",
        write: null,
        removable: true,
      });
    }
    expect(rowOf(placedForMembers, NEW.id, { removals: new Set([NEW.id]) }).write).toBe("remove");
    // A reader who may switch it on sees the same unticked row, tickable.
    expect(rowOf(pkg({ placements: placedForMembers.placements }), NEW.id)).toMatchObject({
      after: "off",
      verb: "activate",
    });
  });

  it("keeps a space that switched the offer off « off », with or without the offer", () => {
    const switchedOff = pkg({
      org_offer: ADMINS_TEAMS,
      placements: [at(OFF.id, "organization", "inactive")],
      activation: [{ spaceId: OFF.id, activate: "forbidden", deactivate: "allowed" }],
    });
    expect(rowOf(switchedOff, OFF.id, { next: ADMINS_TEAMS }).after).toBe("off");
    expect(rowOf(switchedOff, OFF.id)).toMatchObject({ after: "off", refusal: "activate" });
  });
});

describe("unticking « Tous les espaces d'équipe »", () => {
  it("keeps every space the offer reached as it stands, and writes only the offer", () => {
    const plan = audiencePlan(offeredToTeams(), SPACES, input({ choice: ADMINS }));
    expect(Object.fromEntries(plan.rows.map((entry) => [entry.id, entry.after]))).toEqual({
      spc_on: "active",
      spc_off: "off",
      spc_new: "absent",
    });
    expect(plan.rows.find((entry) => entry.id === OFF.id)?.removable).toBe(true);
    expect(plan.steps).toEqual([{ kind: "offer", offer: ADMINS }]);
    expect(narrowingWarnings(plan.current, plan.chosen, plan.rows, offeredToTeams()).teams).toBe(
      false,
    );
  });

  it("switches a kept space off once unticked, takes one away marked « Retirer », after the offer", () => {
    const plan = audiencePlan(
      offeredToTeams(),
      SPACES,
      input({
        choice: ADMINS,
        ticks: { spc_on: false, spc_new: true },
        removals: new Set([OFF.id]),
      }),
    );
    expect(plan.steps).toEqual([
      { kind: "offer", offer: ADMINS },
      { kind: "space", spaceId: OFF.id, verb: "remove" },
      { kind: "space", spaceId: ON.id, verb: "deactivate" },
      { kind: "space", spaceId: NEW.id, verb: "activate" },
    ]);
    expect(narrowingWarnings(plan.current, plan.chosen, plan.rows, offeredToTeams()).teams).toBe(
      true,
    );
  });

  it("withdraws an offer reaching nothing else, which keeps the spaces it placed", () => {
    const standing = offeredToTeams(TEAMS);
    const plan = audiencePlan(
      standing,
      SPACES,
      input({ choice: { ...TEAMS, all_team_spaces: false } }),
    );
    expect(plan.steps).toEqual([{ kind: "offer", offer: null }]);
    expect(Object.fromEntries(plan.rows.map((entry) => [entry.id, entry.after]))).toMatchObject({
      spc_on: "active",
      spc_off: "off",
    });
    expect(narrowingWarnings(plan.current, plan.chosen, plan.rows, standing).teams).toBe(false);
  });
});

describe("a retry after a partial save", () => {
  const choice = input({ choice: ADMINS, ticks: { spc_new: true }, removals: new Set([OFF.id]) });

  it("plans again from the refetched library and sends only what is left", () => {
    expect(audiencePlan(offeredToTeams(), SPACES, choice).steps).toHaveLength(3);
    // The offer went through; the removal failed.
    const kept = pkg({
      org_offer: ADMINS,
      placements: [at(ON.id, "shared", "active"), at(OFF.id, "shared", "inactive")],
    });
    expect(audiencePlan(kept, SPACES, choice).steps).toEqual([
      { kind: "space", spaceId: OFF.id, verb: "remove" },
      { kind: "space", spaceId: NEW.id, verb: "activate" },
    ]);
    // The removal went through too; the activation failed.
    const removed = pkg({ org_offer: ADMINS, placements: [at(ON.id, "shared", "active")] });
    expect(audiencePlan(removed, SPACES, choice).steps).toEqual([
      { kind: "space", spaceId: NEW.id, verb: "activate" },
    ]);
  });

  it("never switches on a space the offer kept switched off", () => {
    const kept = pkg({ org_offer: ADMINS, placements: [at(OFF.id, "shared", "inactive")] });
    const plan = audiencePlan(kept, SPACES, input({ choice: ADMINS }));
    expect(plan.steps).toEqual([]);
    expect(plan.rows.find((entry) => entry.id === OFF.id)?.after).toBe("off");
  });
});

describe("the activation that opened the dialog", () => {
  const personal = (spaceId: string) => ({ spaceId, personal: true });

  it("from the reader's personal space, offers it to the administrators at least", () => {
    const plan = audiencePlan(pkg(), SPACES, input({ activation: personal("spc_me") }));
    expect(plan).toMatchObject({ offerOnly: true, chosen: ADMINS, activates: true });
    expect(plan.steps).toEqual([{ kind: "offer", offer: ADMINS }]);
  });

  it("widens only a standing offer that reaches no personal space", () => {
    const open = (offer: OrgOffer) =>
      audiencePlan(pkg({ org_offer: offer }), SPACES, input({ activation: personal("spc_me") }))
        .chosen;
    expect(open(TEAMS)).toEqual({ personal_spaces: "admins", all_team_spaces: true });
    const everyone: OrgOffer = { personal_spaces: "all", all_team_spaces: true };
    expect(open(everyone)).toEqual(everyone);
  });

  it("switches the package on in its home, the reader's personal space, which no row lists", () => {
    const home = pkg({ home_space_id: "spc_me", placements: [at("spc_me", "home", "inactive")] });
    const plan = audiencePlan(home, SPACES, input({ activation: personal("spc_me") }));
    expect(plan.offerOnly).toBe(false);
    expect(plan.steps).toEqual([{ kind: "space", spaceId: "spc_me", verb: "activate" }]);
  });

  it("from a team space, reports whether the save leaves it running", () => {
    const team = { spaceId: NEW.id, personal: false };
    const ticked = input({ activation: team, ticks: { spc_new: true } });
    expect(audiencePlan(pkg(), SPACES, ticked).activates).toBe(true);
    expect(audiencePlan(pkg(), SPACES, input({ activation: team })).activates).toBe(false);
  });
});

describe("narrowingWarnings", () => {
  it("warns on the personal axis whenever it narrows", () => {
    const standing = pkg({ org_offer: { personal_spaces: "all", all_team_spaces: false } });
    const plan = audiencePlan(standing, SPACES, input({ choice: ADMINS }));
    expect(narrowingWarnings(plan.current, plan.chosen, plan.rows, standing).personal).toBe(true);
  });
});
