// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  audiencePlan,
  homeOnlyBlocked,
  homeOnlyUnticks,
  packageMode,
  projectMove,
  type AudienceInput,
  type AudienceSpace,
} from "../audience-spaces.ts";
import { narrows, reachNarrowing } from "../reach-narrowing.ts";
import type { LibraryPackageItem, LibraryPlacement } from "../../hooks/use-library.ts";
import type { ReachAxes } from "../reach-axes.ts";
import { libraryItem } from "../../test/library-item.ts";

const [ON, OFF, NEW] = ["spc_on", "spc_off", "spc_new"];
const SPACES: AudienceSpace[] = [ON, OFF, NEW].map((id) => ({ id, name: id, member: true }));

const TEAMS: ReachAxes = { all_team_spaces: true };

/** The access step a save writes: the axes and the team spaces chosen one by one. */
const access = (offer: ReachAxes, space_ids: string[] = []) =>
  ({ kind: "access", access: { ...offer, space_ids } }) as const;
/** A library row's `access`: the axes and the team spaces it is placed in one by one. */
const stands = (axes: ReachAxes, space_ids: string[] = []) => ({ ...axes, space_ids });
const NONE: ReachAxes = { all_team_spaces: false };
const deactivate = (spaceId: string) => ({ kind: "space", spaceId, verb: "deactivate" }) as const;

const at = (id: string, via: LibraryPlacement["via"], state: LibraryPlacement["state"]) =>
  ({ space_id: id, via, state, shared_by: null }) satisfies LibraryPlacement;
const may = (spaceId: string, activate: string, deactivate: string) =>
  ({ spaceId, activate, deactivate }) as LibraryPackageItem["activation"][number];

const pkg = (overrides: Partial<LibraryPackageItem> = {}) =>
  libraryItem({
    home_space_id: "spc_home",
    placements: [],
    activation: SPACES.map((entry) => may(entry.id, "allowed", "allowed")),
    ...overrides,
  });
/** Offered to every team space: ON runs it through the offer, OFF switched it off. */
const offeredToTeams = (offer: ReachAxes = TEAMS) =>
  pkg({
    access: stands(offer),
    placements: [at(ON, "organization", "active"), at(OFF, "organization", "inactive")],
  });
const SHARED_ON = pkg({ access: stands(NONE, [ON]), placements: [at(ON, "shared", "active")] });

const planOf = (row: LibraryPackageItem, more: Partial<AudienceInput> = {}) =>
  audiencePlan(row, SPACES, {
    choice: NONE,
    ticks: {},
    workingSpaceId: null,
    ...more,
  });
const rowOf = (row: LibraryPackageItem, id: string, more: Partial<AudienceInput> = {}) =>
  planOf(row, more).rows.find((entry) => entry.id === id)!;
/** What a save takes away, measured as the dialog's confirmation measures it. */
const narrowingOf = (plan: ReturnType<typeof planOf>) =>
  reachNarrowing(
    plan.stored,
    plan.access ?? plan.stored,
    plan.teamSpaces.map((entry) => entry.id),
  );
/** The `after` of ON, OFF, NEW. */
const afters = (row: LibraryPackageItem, more: Partial<AudienceInput> = {}) =>
  planOf(row, more).rows.map((entry) => entry.after);

describe("the team spaces' rows", () => {
  it("puts the working space first", () => {
    const { rows } = planOf(pkg(), { workingSpaceId: NEW });
    expect(rows.map((entry) => entry.id)).toEqual([NEW, ON, OFF]);
  });
  it("puts the home before the working space, marked, ticked and locked", () => {
    const homed = pkg({ home_space_id: OFF, placements: [at(OFF, "home", "active")] });
    const { rows } = planOf(homed, { workingSpaceId: NEW });
    expect(rows.map((entry) => [entry.id, entry.home])).toEqual([
      [OFF, true],
      [NEW, false],
      [ON, false],
    ]);
    expect(rows[0]).toMatchObject({ removable: false, verb: null, checked: true });
  });
  it("ticks every space the offer places, switched on or off", () => {
    const plan = planOf(offeredToTeams(), { choice: TEAMS, workingSpaceId: ON });
    expect(plan.rows.map((entry) => [entry.id, entry.here, entry.checked])).toEqual([
      [ON, true, true],
      [OFF, false, true],
      [NEW, false, true],
    ]);
    expect(plan.rows.filter((entry) => entry.after === "off").map((entry) => entry.id)).toEqual([
      OFF,
    ]);
  });
  it("shows what the chosen offer leaves before it is saved", () => {
    expect(afters(offeredToTeams(), { choice: TEAMS })).toEqual(["viaOffer", "off", "viaOffer"]);
    expect(afters(pkg(), { choice: TEAMS })).toEqual(["viaOffer", "viaOffer", "viaOffer"]);
  });

  it("switches a ticked space on, or places it for its members where the reader may only share", () => {
    const ticked = { ticks: { spc_new: true } };
    expect(afters(pkg(), ticked)[2]).toBe("active");
    const shareOnly = pkg({ activation: [] });
    // Until the save: once written, the placement reads « off » like any inactive one.
    expect(afters(shareOnly, ticked)[2]).toBe("awaitingMembers");
    expect(afters(shareOnly)[2]).toBe("absent");
  });

  it("offers no share to a team space the reader is not a member of, nor to the home", () => {
    const guest: AudienceSpace = { id: "spc_guest", name: "spc_guest", member: false };
    const home: AudienceSpace = { id: "spc_home", name: "spc_home", member: true };
    const { rows } = audiencePlan(pkg({ activation: [] }), [...SPACES, guest, home], {
      choice: NONE,
      ticks: {},
      workingSpaceId: null,
    });
    const verbOf = (id: string) => rows.find((entry) => entry.id === id)?.verb;
    expect(verbOf(NEW)).toBe("share");
    expect(verbOf(guest.id)).toBeNull();
    expect(verbOf(home.id)).toBeNull();
  });

  it("locks a space the reader may not change, says why, and ignores its tick", () => {
    const locked = pkg({
      allowed_actions: ["set_axis"],
      activation: [may(NEW, "forbidden", "forbidden")],
    });
    const plan = planOf(locked, { ticks: { spc_new: true } });
    expect(plan.rows[2]).toMatchObject({ verb: null, refusal: "activate", after: "absent" });
    expect(plan.steps).toEqual([]);
  });
});

describe("unticking a space", () => {
  const untick = { ticks: { spc_on: false } };
  const check = (row: LibraryPackageItem, id: string, more: Partial<AudienceInput>, want: object) =>
    expect(rowOf(row, id, more)).toMatchObject(want);

  it("removes a shared placement, never only switching it off", () => {
    check(SHARED_ON, ON, {}, { verb: "remove", removable: true, checked: true });
    check(SHARED_ON, ON, untick, { write: "remove", after: "absent", checked: false });
    expect(planOf(SHARED_ON, untick).steps).toEqual([access(NONE)]);
    check(SHARED_ON, ON, { choice: TEAMS }, { removable: false, verb: null });
  });

  it("withdraws the placement of a reader without the home's share alone, outside the access", () => {
    const recipient = pkg({
      allowed_actions: ["set_axis"],
      access: stands(NONE, [ON]),
      placements: [at(ON, "shared", "active")],
      activation: [may(ON, "allowed", "allowed")],
    });
    const plan = planOf(recipient, { choice: null, ...untick });
    expect(plan.rows[0]).toMatchObject({ removable: true, write: "remove" });
    expect(plan.steps).toEqual([{ kind: "space", spaceId: ON, verb: "remove" }]);
    // The confirmation still names the space it leaves.
    expect(reachNarrowing(plan.stored, plan.reachAfter, [ON]).teamSpaceIds).toEqual([ON]);
  });

  it("locks the tick of a placement the reader may not remove, whatever its switch", () => {
    const kept = pkg({
      allowed_actions: ["set_axis"],
      access: stands(NONE, [ON]),
      placements: [at(ON, "shared", "active")],
      activation: [may(ON, "allowed", "forbidden")],
    });
    check(kept, ON, untick, { verb: null, write: null, after: "active", checked: true });
    expect(homeOnlyBlocked(planOf(kept).rows)).toBe(true);
    expect(homeOnlyBlocked(planOf(SHARED_ON).rows)).toBe(false);
  });

  it("ticks a placement switched off there, unticking it removes it", () => {
    const savedShare = pkg({
      access: stands(NONE, [NEW]),
      placements: [at(NEW, "shared", "inactive")],
      activation: [may(NEW, "forbidden", "allowed")],
    });
    check(savedShare, NEW, {}, { after: "off", checked: true, verb: "remove", refusal: null });
    check(savedShare, NEW, { ticks: { spc_new: true } }, { write: null });
    check(savedShare, NEW, { ticks: { spc_new: false } }, { write: "remove" });
  });

  it("keeps a space that switched the offer off « off », with or without the offer", () => {
    const switchedOff = pkg({
      access: stands(TEAMS),
      placements: [at(OFF, "organization", "inactive")],
      activation: [may(OFF, "forbidden", "allowed")],
    });
    check(switchedOff, OFF, { choice: TEAMS }, { after: "off", checked: true });
    check(switchedOff, OFF, {}, { after: "off", checked: true });
  });
});

describe("unticking « Tous les espaces d'équipe »", () => {
  it("keeps every space the offer held as it stands, naming it in the access it writes", () => {
    const plan = planOf(offeredToTeams());
    expect(plan.rows.map((entry) => entry.after)).toEqual(["active", "off", "absent"]);
    expect(plan.rows[1]?.removable).toBe(true);
    expect(plan.steps).toEqual([access(NONE, [ON, OFF])]);
    // NEW held nothing but was reached by the axis: it stops being.
    expect(narrowingOf(plan)).toEqual({ teamSpaceIds: [NEW] });
  });

  it("names a space it ticks in the access, which places it on, and drops one unticked", () => {
    const plan = planOf(offeredToTeams(), { ticks: { spc_off: false, spc_new: true } });
    expect(plan.steps).toEqual([access(NONE, [ON, NEW])]);
    expect(narrowingOf(plan)).toEqual({ teamSpaceIds: [OFF] });
  });

  it("writes the axis off for an offer reaching nothing else, keeping the spaces it held", () => {
    const plan = planOf(offeredToTeams(TEAMS), { choice: { ...TEAMS, all_team_spaces: false } });
    expect(plan.steps).toEqual([access({ all_team_spaces: false }, [ON, OFF])]);
    expect(plan.rows.map((entry) => entry.after)).toEqual(["active", "off", "absent"]);
  });
});

describe("a retry after a partial save", () => {
  it("plans again from the refetched library: a written access is not sent twice", () => {
    const more = { ticks: { spc_off: false, spc_new: true } };
    expect(planOf(offeredToTeams(), more).steps).toEqual([access(NONE, [ON, NEW])]);
    const written = pkg({
      access: stands(NONE, [NEW, ON]),
      placements: [at(ON, "shared", "active"), at(NEW, "shared", "active")],
    });
    expect(planOf(written, more).steps).toEqual([]);
  });

  it("never switches on a space the offer kept switched off", () => {
    const kept = pkg({
      access: stands(NONE, [OFF]),
      placements: [at(OFF, "shared", "inactive")],
    });
    expect(planOf(kept).steps).toEqual([]);
    expect(rowOf(kept, OFF).after).toBe("off");
  });
});

describe("what the library row says", () => {
  it("switches the spaces of a package the deployment activates everywhere, its ticks locked", () => {
    const everywhere = pkg({
      source: "system",
      home_space_id: null,
      active_by_default: true,
      placements: [at(ON, "system", "active")],
    });
    const plan = planOf(everywhere, { choice: null, switches: { spc_on: false } });
    expect(plan.offerShown).toBe(false);
    expect(plan.rows.every((entry) => entry.checked && entry.verb === null)).toBe(true);
    expect(plan.steps).toEqual([deactivate(ON)]);
  });

  it("projects the team spaces of an offer the reader may not change, and writes no access", () => {
    const plan = planOf(pkg({ access: stands(TEAMS), allowed_actions: [] }), { choice: null });
    expect(plan.rows.map((entry) => entry.after)).toEqual(["viaOffer", "viaOffer", "viaOffer"]);
    expect(plan.steps).toEqual([]);
  });

  it('joins a space whose row holds no placement (`state: "none"`) through the access', () => {
    const none = pkg({ access: stands(NONE), placements: [at(NEW, "system", "none")] });
    const plan = planOf(none, { ticks: { spc_new: true } });
    expect(plan.steps).toEqual([access(NONE, [NEW])]);
  });
});

describe("the activation « Activer » asks for", () => {
  const personal = { spaceId: "spc_me", personal: true };
  const opened = (row: LibraryPackageItem, more: Partial<AudienceInput> = {}) =>
    planOf(row, { choice: null, activation: personal, ...more });

  it("from the reader's personal space, switches on a package reached there and leaves the offer as it stands", () => {
    const plan = opened(pkg({ placements: [at("spc_me", "organization", "inactive")] }));
    expect(plan).toMatchObject({ chosen: NONE, activates: true });
    expect(plan.steps).toEqual([{ kind: "space", spaceId: "spc_me", verb: "activate" }]);
  });

  it("writes nothing for a package that does not reach the personal space (the server refuses it)", () => {
    const plan = opened(pkg());
    expect(plan.steps).toEqual([]);
  });

  it("switches the package on in its home, the reader's personal space, which no row lists", () => {
    const home = pkg({ home_space_id: "spc_me", placements: [at("spc_me", "home", "inactive")] });
    expect(opened(home).steps).toEqual([{ kind: "space", spaceId: "spc_me", verb: "activate" }]);
  });

  it("from a team space, reports whether the save leaves it running", () => {
    const team = { activation: { spaceId: NEW, personal: false } };
    expect(opened(pkg(), { ...team, ticks: { spc_new: true } }).activates).toBe(true);
    expect(opened(pkg(), team).activates).toBe(false);
  });

  it("switches on a team space that holds it switched off, its tick standing", () => {
    const held = pkg({ access: stands(NONE, [OFF]), placements: [at(OFF, "shared", "inactive")] });
    const plan = opened(held, { activation: { spaceId: OFF, personal: false } });
    expect(plan.steps).toEqual([{ kind: "space", spaceId: OFF, verb: "activate" }]);
    expect(plan.activates).toBe(true);
  });
});

// The server refuses a team axis beside chosen spaces (400) and a share or a removal of a team
// space the axis covers (409 `space_covered_by_axis`): no save may send either.
describe("under « Tous les espaces d'équipe »", () => {
  const ticks = { spc_on: true, spc_off: true, spc_new: true };

  it("chooses no space once the reader turns the axis on, and a tick writes nothing", () => {
    const shared = pkg({
      access: stands(NONE, [ON, OFF]),
      placements: [at(ON, "shared", "active"), at(OFF, "shared", "inactive")],
    });
    const plan = planOf(shared, { choice: TEAMS, ticks });
    expect(plan.access).toEqual(stands(TEAMS));
    expect(plan.rows.map((entry) => entry.write)).toEqual([null, null, null]);
    expect(plan.steps).toEqual([access(TEAMS)]);
  });

  it("never switches a space on or off: the space's own library does", () => {
    expect(planOf(offeredToTeams(), { choice: null, ticks: { spc_on: false } }).steps).toEqual([]);
    expect(planOf(offeredToTeams(), { choice: null, ticks: { spc_off: true } }).steps).toEqual([]);
  });

  it("offers no share nor removal for a team space a standing axis covers", () => {
    const covered = pkg({
      access: stands(TEAMS),
      allowed_actions: [],
      placements: [at(ON, "organization", "active"), at(OFF, "organization", "inactive")],
      activation: [],
    });
    const plan = planOf(covered, { choice: null, ticks });
    expect(plan.rows.map((entry) => [entry.verb, entry.removable])).toEqual([
      [null, false],
      [null, false],
      [null, false],
    ]);
    expect(plan.steps).toEqual([]);
  });
});

it("switches a system package on in a team space by its switch, its tick locked", () => {
  const system = pkg({
    source: "system",
    home_space_id: null,
    allowed_actions: ["set_axis"],
    placements: [at(NEW, "system", "none")],
  });
  const plan = planOf(system, { choice: NONE, switches: { spc_new: true } });
  const row = plan.rows.find((entry) => entry.id === NEW);
  expect([row?.checked, row?.verb]).toEqual([true, null]);
  expect(plan.steps).toEqual([{ kind: "space", spaceId: NEW, verb: "activate" }]);
});

it("gives a package with a home its « {home} uniquement » mode, and a system package none", () => {
  const system = pkg({ source: "system", home_space_id: null, allowed_actions: ["set_axis"] });
  expect(planOf(system, { choice: NONE, ticks: {} }).ownShown).toBe(false);
  expect(planOf(pkg(), { choice: NONE, ticks: {} }).ownShown).toBe(true);
});

describe("a system package under « Toute l'organisation »", () => {
  const system = pkg({
    source: "system",
    home_space_id: null,
    allowed_actions: ["set_axis"],
    placements: [at(ON, "system", "none"), at(OFF, "system", "none")],
  });
  const plan = planOf(system, { choice: TEAMS, ticks: {} });

  it("ticks every team space and locks the tick: the axis holds them all", () => {
    expect(plan.rows.map((entry) => [entry.checked, entry.verb])).toEqual([
      [true, null],
      [true, null],
      [true, null],
    ]);
  });

  it("switches a space off in its own column, the access untouched", () => {
    const off = planOf(system, { choice: TEAMS, ticks: {}, switches: { spc_on: false } });
    expect(off.access).toEqual(stands(TEAMS));
    expect(off.rows.find((entry) => entry.id === ON)?.checked).toBe(true);
  });
});

// The server refuses space_ids on a system package (400): only the axes apply to it.
describe("a system package leaving « Tous les espaces d'équipe »", () => {
  const system = pkg({
    source: "system",
    home_space_id: null,
    allowed_actions: ["set_axis"],
    access: stands(TEAMS),
    placements: [
      at(ON, "organization", "active"),
      at(OFF, "organization", "inactive"),
      at(NEW, "system", "active"),
    ],
  });
  const plan = planOf(system, { choice: NONE, ticks: { spc_on: false, spc_off: false } });

  it("chooses no space and removes none", () => {
    expect(plan.access).toEqual(stands(NONE));
    expect(plan.rows.map((entry) => entry.removable)).toEqual([false, false, false]);
  });

  it("keeps every space, switched off where only the offer ran it", () => {
    expect(plan.rows.map((entry) => [entry.after, entry.checked])).toEqual([
      ["off", true],
      ["off", true],
      ["active", true],
    ]);
  });

  it("narrows no space: the package stays in each", () => {
    expect(narrowingOf(plan).teamSpaceIds).toEqual([]);
  });

  it("switches back on the spaces the reader keeps running", () => {
    const kept = planOf(system, { choice: NONE, switches: { spc_on: true } });
    expect(kept.steps).toEqual([
      { kind: "access", access: stands(NONE) },
      { kind: "space", spaceId: ON, verb: "activate" },
    ]);
  });
});

describe("the team spaces' mode", () => {
  it("stands on the offer, on the spaces beyond the home ticked, or on its home alone", () => {
    expect(packageMode(planOf(offeredToTeams(), { choice: TEAMS }))).toBe("all");
    expect(packageMode(planOf(SHARED_ON))).toBe("chosen");
    expect(packageMode(planOf(pkg()))).toBe("own");
  });

  it("« {home} uniquement » leaving the offer unticks what it kept, on or off, and the save names none", () => {
    const left = planOf(offeredToTeams(), { choice: NONE });
    const unticks = homeOnlyUnticks(left.rows);
    expect(unticks).toEqual([ON, OFF]);
    const ticks = Object.fromEntries(unticks.map((id) => [id, false]));
    const done = planOf(offeredToTeams(), { choice: NONE, ticks });
    expect(packageMode(done)).toBe("own");
    expect(done.access?.space_ids).toEqual([]);
    expect(done.access?.all_team_spaces).toBe(false);
  });

  it("« {home} uniquement » withdraws a shared space", () => {
    const unticks = homeOnlyUnticks(planOf(SHARED_ON).rows);
    expect(unticks).toEqual([ON]);
    expect(packageMode(planOf(SHARED_ON, { ticks: { spc_on: false } }))).toBe("own");
  });
});

describe("a space's switch", () => {
  const activate = (spaceId: string) => ({ kind: "space", spaceId, verb: "activate" }) as const;

  it("switches a space the offer reaches off, or back on, without touching the access", () => {
    const plan = planOf(offeredToTeams(), {
      choice: null,
      switches: { spc_on: false, spc_off: true },
    });
    expect(plan.steps).toEqual([deactivate(ON), activate(OFF)]);
    expect(plan.rows.map((entry) => [entry.id, entry.active, entry.checked])).toEqual([
      [ON, false, true],
      [OFF, true, true],
      [NEW, true, true],
    ]);
  });

  it("writes nothing for a switch put back where it stands", () => {
    expect(planOf(offeredToTeams(), { choice: null, switches: { spc_on: true } }).steps).toEqual(
      [],
    );
  });

  it("switches a space the access joins off after the access places it on", () => {
    const plan = planOf(pkg(), { ticks: { spc_new: true }, switches: { spc_new: false } });
    expect(plan.steps).toEqual([access(NONE, [NEW]), deactivate(NEW)]);
    expect(
      rowOf(pkg(), NEW, { ticks: { spc_new: true }, switches: { spc_new: false } }),
    ).toMatchObject({ after: "off", checked: true, active: false });
  });

  it("locks the switch of a space without access, of a share waiting for its members, and says why it is refused", () => {
    expect(rowOf(pkg(), NEW)).toMatchObject({ switchVerb: null, switchRefusal: null });
    const shareOnly = pkg({ activation: [] });
    expect(rowOf(shareOnly, NEW, { ticks: { spc_new: true } }).switchVerb).toBeNull();
    const forbidden = pkg({
      access: stands(NONE, [ON]),
      placements: [at(ON, "shared", "active")],
      activation: [may(ON, "allowed", "forbidden")],
    });
    expect(rowOf(forbidden, ON, { switches: { spc_on: false } })).toMatchObject({
      switchVerb: null,
      switchRefusal: "deactivate",
      active: true,
    });
    expect(planOf(forbidden, { switches: { spc_on: false } }).steps).toEqual([]);
  });

  it("switches the reader's personal space, which has no tick, when the package is there", () => {
    const mine = pkg({
      placements: [at("spc_me", "organization", "active")],
      activation: [may("spc_me", "allowed", "allowed")],
    });
    const plan = planOf(mine, { personalSpaceId: "spc_me", switches: { spc_me: false } });
    expect(plan.personal).toMatchObject({ id: "spc_me", active: false, flip: "deactivate" });
    expect(plan.steps).toEqual([deactivate("spc_me")]);
    expect(planOf(pkg(), { personalSpaceId: "spc_me" }).personal).toBeNull();
  });
});

describe("planning on a move of the owner", () => {
  const homed = pkg({
    home_space_id: ON,
    access: stands(NONE, [NEW]),
    placements: [at(ON, "home", "active"), at(NEW, "shared", "inactive")],
  });

  it("makes the new owner the home, switched on, and keeps the space left as a chosen space", () => {
    const moved = projectMove(homed, { spaceId: OFF, keep: true, leavingTeam: true });
    expect(moved.home_space_id).toBe(OFF);
    expect(moved.access.space_ids).toEqual([NEW, ON]);
    expect(moved.placements).toEqual([
      at(ON, "shared", "active"),
      at(NEW, "shared", "inactive"),
      at(OFF, "home", "active"),
    ]);
    // Planned on it, the save writes no access: the move wrote it.
    expect(planOf(moved, { choice: null }).steps).toEqual([]);
  });

  it("withdraws the space left unless it is kept, and keeps a new home that had switched it off", () => {
    const offHere = pkg({
      ...homed,
      placements: [...homed.placements, at(OFF, "shared", "inactive")],
    });
    const moved = projectMove(offHere, { spaceId: OFF, keep: false, leavingTeam: true });
    expect(moved.placements).toEqual([at(NEW, "shared", "inactive"), at(OFF, "home", "inactive")]);
    expect(moved.access.space_ids).toEqual([NEW]);
  });

  it("turns the space left into an offer row where the team axis reaches it", () => {
    const offered = pkg({
      ...homed,
      access: stands(TEAMS),
      placements: [at(ON, "home", "active")],
    });
    const moved = projectMove(offered, { spaceId: NEW, keep: false, leavingTeam: true });
    expect(moved.placements).toEqual([at(ON, "organization", "active"), at(NEW, "home", "active")]);
    expect(moved.access.space_ids).toEqual([]);
  });

  it("leaves the row as it is without a move", () => {
    expect(projectMove(homed, null)).toBe(homed);
    expect(projectMove(homed, { spaceId: ON, keep: true, leavingTeam: true })).toBe(homed);
  });
});

describe("the owner a move leaves", () => {
  const homed = pkg({
    home_space_id: ON,
    access: stands(NONE),
    placements: [at(ON, "home", "active")],
  });
  const move = (keep: boolean) => projectMove(homed, { spaceId: OFF, keep, leavingTeam: true });
  const planned = (keep: boolean, more: Partial<AudienceInput> = {}) =>
    planOf(move(keep), { choice: null, leftSpaceId: ON, ...more });

  it("is a row after the new home, ticked by default: a chosen space the reader may untick", () => {
    const plan = planned(true);
    expect(plan.rows.map((entry) => [entry.id, entry.home, entry.previous])).toEqual([
      [OFF, true, false],
      [ON, false, true],
      [NEW, false, false],
    ]);
    expect(plan.rows[1]).toMatchObject({ checked: true, verb: "remove", write: null });
    expect(packageMode(plan)).toBe("chosen");
    expect(homeOnlyUnticks(plan.rows)).toEqual([ON]);
    expect(homeOnlyBlocked(plan.rows)).toBe(false);
    // The move writes it (`keep_in_previous_home`): the access has nothing to add.
    expect(plan.steps).toEqual([]);
    expect(narrows(reachNarrowing(plan.stored, plan.reachAfter, [ON, NEW]))).toBe(false);
  });

  it("unticked, is left by the move: a narrowing of the access, written by the move alone", () => {
    const plan = planned(false, { ticks: { [ON]: false } });
    expect(plan.rows[1]).toMatchObject({ id: ON, checked: false, verb: "share", write: null });
    expect(packageMode(plan)).toBe("own");
    expect(plan.steps).toEqual([]);
    expect(reachNarrowing(plan.stored, plan.reachAfter, [ON, NEW]).teamSpaceIds).toEqual([ON]);
  });

  it("under the offer is an ordinary row of it", () => {
    const offered = pkg({
      home_space_id: ON,
      access: stands(TEAMS),
      placements: [at(ON, "home", "active")],
    });
    const plan = planOf(projectMove(offered, { spaceId: OFF, keep: true, leavingTeam: true }), {
      choice: null,
      leftSpaceId: ON,
    });
    expect(plan.rows[1]).toMatchObject({ id: ON, previous: true, checked: true, verb: null });
    expect(plan.stored).toEqual(stands(TEAMS));
  });
});
