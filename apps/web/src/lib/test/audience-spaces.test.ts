// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  audiencePlan,
  homeOnlyEdits,
  packageMode,
  type AudienceInput,
  type AudienceSpace,
} from "../audience-spaces.ts";
import { reachNarrowing } from "../reach-narrowing.ts";
import type { LibraryPackageItem, LibraryPlacement } from "../../hooks/use-library.ts";
import type { ReachAxes } from "../reach-axes.ts";
import { libraryItem } from "../../test/library-item.ts";

const [ON, OFF, NEW] = ["spc_on", "spc_off", "spc_new"];
const SPACES: AudienceSpace[] = [ON, OFF, NEW].map((id) => ({ id, name: id, member: true }));

const PERSONAL: ReachAxes = { all_personal_spaces: true, all_team_spaces: false };
const TEAMS: ReachAxes = { all_personal_spaces: false, all_team_spaces: true };
const EVERYONE: ReachAxes = { all_personal_spaces: true, all_team_spaces: true };

/** The access step a save writes: the axes and the team spaces chosen one by one. */
const access = (offer: ReachAxes, space_ids: string[] = []) =>
  ({ kind: "access", access: { ...offer, space_ids } }) as const;
/** A library row's `access`: the axes and the team spaces it is placed in one by one. */
const stands = (axes: ReachAxes, space_ids: string[] = []) => ({ ...axes, space_ids });
const NONE: ReachAxes = { all_personal_spaces: false, all_team_spaces: false };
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
const offeredToTeams = (offer: ReachAxes = EVERYONE) =>
  pkg({
    access: stands(offer),
    placements: [at(ON, "organization", "active"), at(OFF, "organization", "inactive")],
  });
const SHARED_ON = pkg({ access: stands(NONE, [ON]), placements: [at(ON, "shared", "active")] });

const planOf = (row: LibraryPackageItem, more: Partial<AudienceInput> = {}) =>
  audiencePlan(row, SPACES, {
    choice: PERSONAL,
    ticks: {},
    removals: new Set(),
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
  it("puts the home before the working space, marked, never removable, its switch kept", () => {
    const homed = pkg({ home_space_id: OFF, placements: [at(OFF, "home", "active")] });
    const { rows } = planOf(homed, { workingSpaceId: NEW });
    expect(rows.map((entry) => [entry.id, entry.home])).toEqual([
      [OFF, true],
      [NEW, false],
      [ON, false],
    ]);
    expect(rows[0]).toMatchObject({ removable: false, verb: "deactivate", checked: true });
  });
  it("marks the working space and ticks the rows that run or wait, counting those switched off", () => {
    const plan = planOf(offeredToTeams(), { choice: EVERYONE, workingSpaceId: ON });
    expect(plan.rows.map((entry) => [entry.id, entry.here, entry.checked])).toEqual([
      [ON, true, true],
      [OFF, false, false],
      [NEW, false, true],
    ]);
    expect(plan.switchedOff).toBe(1);
  });
  it("shows what the chosen offer leaves before it is saved", () => {
    expect(afters(offeredToTeams(), { choice: EVERYONE })).toEqual(["viaOffer", "off", "viaOffer"]);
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
      choice: PERSONAL,
      ticks: {},
      removals: new Set(),
      workingSpaceId: null,
    });
    const verbOf = (id: string) => rows.find((entry) => entry.id === id)?.verb;
    expect(verbOf(NEW)).toBe("share");
    expect(verbOf(guest.id)).toBeNull();
    expect(verbOf(home.id)).toBeNull();
  });

  it("locks a space the reader may not change, says why, and ignores its tick", () => {
    const locked = pkg({
      allowed_actions: ["set_axes"],
      activation: [may(NEW, "forbidden", "forbidden")],
    });
    const plan = planOf(locked, { ticks: { spc_new: true } });
    expect(plan.rows[2]).toMatchObject({ verb: null, refusal: "activate", after: "absent" });
    expect(plan.steps).toEqual([access(PERSONAL)]);
  });
});

describe("unticking a space, and « Retirer »", () => {
  const noDeactivate = (overrides: Partial<LibraryPackageItem> = {}) =>
    pkg({
      access: stands(NONE, [ON]),
      placements: [at(ON, "shared", "active")],
      activation: [may(ON, "allowed", "forbidden")],
      ...overrides,
    });
  const savedShare = pkg({
    access: stands(NONE, [NEW]),
    placements: [at(NEW, "shared", "inactive")],
    activation: [may(NEW, "forbidden", "allowed")],
  });
  const untick = { ticks: { spc_on: false } };
  const check = (row: LibraryPackageItem, id: string, more: Partial<AudienceInput>, want: object) =>
    expect(rowOf(row, id, more)).toMatchObject(want);

  it("switches a shared running placement off, keeping it; « Retirer » takes it away and wins over the tick", () => {
    check(SHARED_ON, ON, untick, {
      verb: "deactivate",
      write: "deactivate",
      after: "off",
      removable: true,
    });
    check(SHARED_ON, ON, {}, { removable: true });
    check(
      SHARED_ON,
      ON,
      { ...untick, removals: new Set([ON]) },
      { write: "remove", after: "absent" },
    );
    check(SHARED_ON, ON, { choice: TEAMS }, { removable: false });
  });

  it("withdraws the placement of a reader without the home's share alone, outside the access", () => {
    const recipient = pkg({
      allowed_actions: ["set_axes"],
      access: stands(NONE, [ON]),
      placements: [at(ON, "shared", "active")],
      activation: [may(ON, "allowed", "allowed")],
    });
    const plan = planOf(recipient, { choice: null, removals: new Set([ON]) });
    expect(plan.rows[0]).toMatchObject({ removable: true, write: "remove" });
    expect(plan.steps).toEqual([{ kind: "space", spaceId: ON, verb: "remove" }]);
    // The confirmation still names the space it leaves.
    expect(reachNarrowing(plan.stored, plan.reachAfter, [ON]).teamSpaceIds).toEqual([ON]);
    // The home's sharer removes it through the access.
    expect(planOf(SHARED_ON, { choice: null, removals: new Set([ON]) }).steps).toEqual([
      access(NONE),
    ]);
  });

  it("locks the tick of a placement the reader may not switch off, yet lets the sharer remove it", () => {
    const refused = { verb: null, refusal: "deactivate", write: null, after: "active" };
    check(noDeactivate({ allowed_actions: ["set_axes"] }), ON, untick, {
      ...refused,
      removable: false,
    });
    check(noDeactivate(), ON, {}, { verb: null, removable: true });
  });

  it("shows a saved share as off, locked with its refusal for a reader who may not switch it on", () => {
    const locked = { after: "off", verb: null, refusal: "activate", write: null, removable: true };
    for (const value of [true, false]) {
      check(savedShare, NEW, { ticks: { spc_new: value } }, locked);
    }
    check(savedShare, NEW, { removals: new Set([NEW]) }, { write: "remove" });
    // A reader who may switch it on sees the same unticked row, tickable.
    const tickable = pkg({ access: savedShare.access, placements: savedShare.placements });
    check(tickable, NEW, {}, { after: "off", verb: "activate" });
  });

  it("keeps a space that switched the offer off « off », with or without the offer", () => {
    const switchedOff = pkg({
      access: stands(EVERYONE),
      placements: [at(OFF, "organization", "inactive")],
      activation: [may(OFF, "forbidden", "allowed")],
    });
    check(switchedOff, OFF, { choice: EVERYONE }, { after: "off" });
    check(switchedOff, OFF, {}, { after: "off", refusal: "activate" });
  });
});

describe("unticking « Tous les espaces d'équipe »", () => {
  it("keeps every space the offer held as it stands, naming it in the access it writes", () => {
    const plan = planOf(offeredToTeams());
    expect(plan.rows.map((entry) => entry.after)).toEqual(["active", "off", "absent"]);
    expect(plan.rows[1]?.removable).toBe(true);
    expect(plan.steps).toEqual([access(PERSONAL, [ON, OFF])]);
    // NEW held nothing but was reached by the axis: it stops being.
    expect(narrowingOf(plan)).toEqual({ teamSpaceIds: [NEW], personal: false });
  });

  it("names a space it switches on in the access, which places it on, and drops one marked « Retirer »", () => {
    const plan = planOf(offeredToTeams(), {
      ticks: { spc_on: false, spc_new: true },
      removals: new Set([OFF]),
    });
    expect(plan.steps).toEqual([access(PERSONAL, [ON, NEW]), deactivate(ON)]);
    expect(narrowingOf(plan)).toEqual({ teamSpaceIds: [OFF], personal: false });
  });

  it("writes both axes off for an offer reaching nothing else, keeping the spaces it held", () => {
    const plan = planOf(offeredToTeams(TEAMS), { choice: { ...TEAMS, all_team_spaces: false } });
    expect(plan.steps).toEqual([
      access({ all_personal_spaces: false, all_team_spaces: false }, [ON, OFF]),
    ]);
    expect(plan.rows.map((entry) => entry.after)).toEqual(["active", "off", "absent"]);
  });
});

describe("a retry after a partial save", () => {
  it("plans again from the refetched library and sends only what is left", () => {
    const more = { ticks: { spc_on: false, spc_new: true }, removals: new Set([OFF]) };
    expect(planOf(offeredToTeams(), more).steps).toEqual([
      access(PERSONAL, [ON, NEW]),
      deactivate(ON),
    ]);
    // The access went through; switching ON off failed.
    const written = pkg({
      access: stands(PERSONAL, [NEW, ON]),
      placements: [at(ON, "shared", "active"), at(NEW, "shared", "active")],
    });
    expect(planOf(written, more).steps).toEqual([deactivate(ON)]);
  });

  it("never switches on a space the offer kept switched off", () => {
    const kept = pkg({
      access: stands(PERSONAL, [OFF]),
      placements: [at(OFF, "shared", "inactive")],
    });
    expect(planOf(kept).steps).toEqual([]);
    expect(rowOf(kept, OFF).after).toBe("off");
  });
});

describe("what the library row says", () => {
  it("edits only the spaces of a package the deployment activates everywhere", () => {
    const everywhere = pkg({ active_by_default: true, placements: [at(ON, "system", "active")] });
    const plan = planOf(everywhere, { choice: null, ticks: { spc_on: false } });
    expect(plan.offerShown).toBe(false);
    expect(plan.steps).toEqual([deactivate(ON)]);
  });

  it("projects the team spaces of an offer the reader may not change, and writes no access", () => {
    const plan = planOf(pkg({ access: stands(TEAMS), allowed_actions: [] }), { choice: null });
    expect(plan.rows.map((entry) => entry.after)).toEqual(["viaOffer", "viaOffer", "viaOffer"]);
    expect(plan.steps).toEqual([]);
  });

  it('joins a space whose row holds no placement (`state: "none"`) through the access', () => {
    const none = pkg({ access: stands(PERSONAL), placements: [at(NEW, "system", "none")] });
    const plan = planOf(none, { ticks: { spc_new: true } });
    expect(plan.steps).toEqual([access(PERSONAL, [NEW])]);
  });
});

describe("the activation that opened the dialog", () => {
  const personal = { spaceId: "spc_me", personal: true };
  const opened = (row: LibraryPackageItem, more: Partial<AudienceInput> = {}) =>
    planOf(row, { choice: null, activation: personal, ...more });

  it("from the reader's personal space, offers it to every personal space at least", () => {
    const plan = opened(pkg());
    expect(plan).toMatchObject({ offerOnly: true, chosen: PERSONAL, activates: true });
    expect(plan.steps).toEqual([access(PERSONAL)]);
  });

  it("widens only a standing offer that reaches no personal space", () => {
    expect(opened(pkg({ access: stands(TEAMS) })).chosen).toEqual(EVERYONE);
    expect(opened(pkg({ access: stands(EVERYONE) })).chosen).toEqual(EVERYONE);
  });

  it("switches the package on in its home, the reader's personal space, which no row lists", () => {
    const home = pkg({ home_space_id: "spc_me", placements: [at("spc_me", "home", "inactive")] });
    const plan = opened(home);
    expect(plan.offerOnly).toBe(false);
    expect(plan.steps).toEqual([{ kind: "space", spaceId: "spc_me", verb: "activate" }]);
    // Its owner row reads the save: running once saved.
    expect(plan.homeRuns).toBe(true);
    expect(planOf(home).homeRuns).toBe(false);
  });

  it("from a team space, reports whether the save leaves it running", () => {
    const team = { activation: { spaceId: NEW, personal: false } };
    expect(opened(pkg(), { ...team, ticks: { spc_new: true } }).activates).toBe(true);
    expect(opened(pkg(), team).activates).toBe(false);
  });
});

it("narrows the personal axis when it goes off", () => {
  const standing = pkg({ access: stands(PERSONAL) });
  const none = { all_personal_spaces: false, all_team_spaces: false };
  expect(narrowingOf(planOf(standing, { choice: none })).personal).toBe(true);
  expect(narrowingOf(planOf(standing)).personal).toBe(false);
});

// The server refuses a team axis beside chosen spaces (400) and a share or a removal of a team
// space the axis covers (409 `space_covered_by_axis`): no save may send either.
describe("under « Tous les espaces d'équipe »", () => {
  const ticks = { spc_on: true, spc_off: true, spc_new: true };

  it("chooses no space and writes no share nor removal once the reader turns the axis on, only switches", () => {
    const shared = pkg({
      access: stands(PERSONAL, [ON, OFF]),
      placements: [at(ON, "shared", "active"), at(OFF, "shared", "inactive")],
    });
    const plan = planOf(shared, { choice: EVERYONE, ticks, removals: new Set([ON, OFF]) });
    expect(plan.access).toEqual(stands(EVERYONE));
    expect(plan.rows.map((entry) => entry.write)).toEqual([null, "activate", null]);
    expect(plan.steps).toEqual([
      access(EVERYONE),
      { kind: "space", spaceId: OFF, verb: "activate" },
    ]);
  });

  it("switches a space off under the axis for a reader who may move it", () => {
    const plan = planOf(offeredToTeams(), { choice: null, ticks: { spc_on: false } });
    expect(plan.rows[0]).toMatchObject({
      verb: "deactivate",
      write: "deactivate",
      removable: false,
    });
    expect(plan.steps).toEqual([deactivate(ON)]);
  });

  it("offers no share for a team space a standing axis covers, to a reader who may not move it", () => {
    const covered = pkg({
      access: stands(TEAMS),
      allowed_actions: [],
      placements: [at(ON, "organization", "active"), at(OFF, "organization", "inactive")],
      activation: [],
    });
    const plan = planOf(covered, { choice: null, ticks, removals: new Set([ON, OFF]) });
    expect(plan.rows.map((entry) => [entry.verb, entry.removable])).toEqual([
      [null, false],
      [null, false],
      [null, false],
    ]);
    expect(plan.steps).toEqual([]);
  });

  it("switches a space that turned the offer off back on, never naming it in the access", () => {
    const covered = pkg({
      access: stands(TEAMS),
      allowed_actions: [],
      placements: [at(OFF, "organization", "inactive")],
      activation: [may(OFF, "allowed", "allowed")],
    });
    const plan = planOf(covered, { choice: null, ticks: { spc_off: true } });
    expect(plan.steps).toEqual([{ kind: "space", spaceId: OFF, verb: "activate" }]);
  });
});

it("switches a system package on in a team space, never choosing the space in its access", () => {
  const system = pkg({
    source: "system",
    home_space_id: null,
    allowed_actions: ["set_axes"],
    placements: [at(NEW, "system", "none")],
  });
  const plan = planOf(system, { choice: NONE, ticks: { spc_new: true } });
  expect(plan.steps).toEqual([{ kind: "space", spaceId: NEW, verb: "activate" }]);
});

// The server refuses space_ids on a system package (400): only the axes apply to it.
describe("a system package leaving « Tous les espaces d'équipe »", () => {
  const system = pkg({
    source: "system",
    home_space_id: null,
    allowed_actions: ["set_axes"],
    access: stands(TEAMS),
    placements: [
      at(ON, "organization", "active"),
      at(OFF, "organization", "inactive"),
      at(NEW, "system", "active"),
    ],
  });
  const plan = planOf(system, { choice: NONE, removals: new Set([ON, OFF]) });

  it("chooses no space and offers no « Retirer »", () => {
    expect(plan.access).toEqual(stands(NONE));
    expect(plan.rows.map((entry) => entry.removable)).toEqual([false, false, false]);
  });

  it("shows the offer's placements withdrawn, a placement of the space's own standing", () => {
    expect(plan.rows.map((entry) => [entry.after, entry.checked])).toEqual([
      ["absent", false],
      ["absent", false],
      ["active", true],
    ]);
  });

  it("names, before saving, the spaces it held only through the offer", () => {
    expect(narrowingOf(plan).teamSpaceIds).toEqual([ON, OFF]);
  });
});

describe("the team spaces' mode", () => {
  it("stands on the offer, on the spaces beyond the home that run the package, or on its home alone", () => {
    expect(packageMode(planOf(offeredToTeams(), { choice: EVERYONE }))).toBe("all");
    expect(packageMode(planOf(SHARED_ON))).toBe("chosen");
    expect(packageMode(planOf(pkg()))).toBe("own");
  });

  it("« {home} uniquement » leaving the offer removes what it kept, on or off, and the save names none", () => {
    const left = planOf(offeredToTeams(), { choice: PERSONAL });
    const edits = homeOnlyEdits(left.rows);
    expect(edits).toEqual({ removals: [ON, OFF], offs: [] });
    const done = planOf(offeredToTeams(), { choice: PERSONAL, removals: new Set(edits.removals) });
    expect(packageMode(done)).toBe("own");
    expect(done.access?.space_ids).toEqual([]);
    expect(done.access?.all_team_spaces).toBe(false);
  });

  it("« {home} uniquement » withdraws a shared space", () => {
    const edits = homeOnlyEdits(planOf(SHARED_ON).rows);
    expect(edits.removals).toEqual([ON]);
    const done = planOf(SHARED_ON, { removals: new Set(edits.removals) });
    expect(packageMode(done)).toBe("own");
  });
});
