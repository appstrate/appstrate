// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  anySpaceToggleable,
  audienceSpaceChanges,
  audienceSpaceRows,
  narrowingWarnings,
  offerReaches,
  ticksAfterNarrowingTeams,
  projectedState,
  saveSteps,
  spaceVerb,
  type AudienceSpace,
  type SpaceVerb,
} from "../audience-spaces.ts";
import type { LibraryPackageItem, LibraryPlacement, OrgOffer } from "../../hooks/use-library.ts";
import type { ActivationRefusal } from "../catalogue-gates.ts";
import { NO_OFFER } from "../org-offer-change.ts";

type Row = Pick<
  LibraryPackageItem,
  "org_offer" | "home_space_id" | "home_writable" | "home_shareable" | "placements" | "activation"
>;

const TILE = { icon: null, color: null };
const TEAM: AudienceSpace = {
  id: "spc_team",
  name: "Équipe",
  ...TILE,
  personal: false,
  member: true,
};
const ME: AudienceSpace = {
  id: "spc_me",
  name: "Mon espace",
  ...TILE,
  personal: true,
  member: true,
};

/** The offers under test: none, the administrators' personal spaces, every team space, everyone. */
const N: OrgOffer = NO_OFFER;
const A: OrgOffer = { personal_spaces: "admins", all_team_spaces: false };
const T: OrgOffer = { personal_spaces: "none", all_team_spaces: true };
const E: OrgOffer = { personal_spaces: "all", all_team_spaces: true };
/** `org_offer` as the library sends it: no offer is `null`. */
const standing = (offer: OrgOffer) => (offer === N ? null : offer);

const ALLOWED = { activate: "allowed", deactivate: "allowed" } as const;
/** No placement marked for removal. */
const NONE: ReadonlySet<string> = new Set();

function row(overrides: Partial<Row> = {}): Row {
  return {
    org_offer: null,
    home_space_id: "spc_home",
    home_writable: false,
    home_shareable: false,
    placements: [],
    activation: [],
    ...overrides,
  };
}

/** The placement of the space under test, by what put it there. */
const PLACED = {
  none: undefined,
  offer: { via: "organization", state: "active" },
  own: { via: "shared", state: "active" },
  home: { via: "home", state: "active" },
  system: { via: "system", state: "active" },
  optOut: { via: "shared", state: "inactive" },
} as const satisfies Record<string, Pick<LibraryPlacement, "via" | "state"> | undefined>;

function placed(space: AudienceSpace, kind: keyof typeof PLACED): LibraryPlacement[] {
  const entry = PLACED[kind];
  return entry ? [{ space_id: space.id, shared_by: null, ...entry }] : [];
}

describe("offerReaches", () => {
  it("reaches the reader's personal space by its axis, a team space by the other", () => {
    expect(offerReaches(E, false)).toBe(true);
    expect(offerReaches(E, true)).toBe(true);
    expect(offerReaches(A, true)).toBe(true);
    expect(offerReaches(A, false)).toBe(false);
    expect(offerReaches(T, false)).toBe(true);
    expect(offerReaches(T, true)).toBe(false);
    expect(offerReaches({ personal_spaces: "all", all_team_spaces: false }, false)).toBe(false);
    expect(offerReaches(N, true)).toBe(false);
    expect(offerReaches(N, false)).toBe(false);
  });
});

describe("projectedState", () => {
  const cases: [
    string,
    OrgOffer,
    OrgOffer,
    AudienceSpace,
    keyof typeof PLACED,
    { active: boolean; viaOffer: boolean },
    string?,
  ][] = [
    // Unchanged audience: what the space runs now.
    ["unchanged, offered", E, E, TEAM, "offer", { active: true, viaOffer: true }],
    ["unchanged, opted out", E, E, TEAM, "optOut", { active: false, viaOffer: false }],
    ["unchanged, no row", A, A, ME, "none", { active: false, viaOffer: false }],
    // Widening reaches the spaces without a row.
    ["team, no row, to everyone", N, E, TEAM, "none", { active: true, viaOffer: true }],
    ["team, no row, to admins", N, A, TEAM, "none", { active: false, viaOffer: false }],
    ["personal, no row, to admins", N, A, ME, "none", { active: true, viaOffer: true }],
    // An opt-out is sticky.
    ["team, opted out, to everyone", N, E, TEAM, "optOut", { active: false, viaOffer: false }],
    ["personal, opted out, to admins", E, A, ME, "optOut", { active: false, viaOffer: false }],
    // A space's own decision stays.
    ["team, own row, withdrawn", E, N, TEAM, "own", { active: true, viaOffer: false }],
    ["team, home, withdrawn", E, N, TEAM, "home", { active: true, viaOffer: false }, "spc_team"],
    ["system default, withdrawn", E, N, TEAM, "system", { active: true, viaOffer: false }],
    // Through the offer only: it follows the offer.
    ["team, offered, withdrawn", E, N, TEAM, "offer", { active: false, viaOffer: false }],
    ["team, offered, to admins", E, A, TEAM, "offer", { active: false, viaOffer: false }],
    ["personal, offered, to admins", E, A, ME, "offer", { active: true, viaOffer: true }],
    // Each axis moves alone.
    [
      "team, offered, personal axis narrowed",
      E,
      { ...E, personal_spaces: "admins" },
      TEAM,
      "offer",
      { active: true, viaOffer: true },
    ],
    ["team, no row, to every team space", N, T, TEAM, "none", { active: true, viaOffer: true }],
    ["personal, no row, to every team space", N, T, ME, "none", { active: false, viaOffer: false }],
    [
      "personal, offered, team axis narrowed",
      E,
      { ...E, all_team_spaces: false },
      ME,
      "offer",
      { active: true, viaOffer: true },
    ],
    [
      "team, opted out, team axis narrowed",
      T,
      N,
      TEAM,
      "optOut",
      { active: false, viaOffer: false },
    ],
    // A personal space not its home runs it only through an offer, whatever its row says.
    ["personal, own row, withdrawn", A, N, ME, "own", { active: false, viaOffer: false }],
    // Its home is its own decision.
    ["personal home, withdrawn", A, N, ME, "home", { active: true, viaOffer: false }, "spc_me"],
  ];

  for (const [label, current, next, space, kind, expected, home] of cases) {
    it(label, () => {
      const pkg = row({
        org_offer: standing(current),
        home_space_id: home ?? "spc_home",
        placements: placed(space, kind),
      });
      expect(projectedState(pkg, space, next)).toEqual(expected);
    });
  }
});

describe("spaceVerb", () => {
  type Cell = LibraryPackageItem["activation"][number];
  const STRANGER: AudienceSpace = { ...TEAM, id: "spc_stranger", member: false };
  const cases: [
    string,
    {
      space: AudienceSpace;
      current: OrgOffer;
      next: OrgOffer;
      placed: keyof typeof PLACED;
      activate?: Cell["activate"];
      deactivate?: Cell["deactivate"];
      shareable?: boolean;
      home?: string;
    },
    boolean,
    SpaceVerb,
    ActivationRefusal | null,
  ][] = [
    // Ticking.
    [
      "activates where the reader may",
      { space: TEAM, current: N, next: N, placed: "none", activate: "allowed" },
      true,
      "activate",
      null,
    ],
    [
      "places for its members with the share right only",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "none",
        activate: "forbidden",
        shareable: true,
      },
      true,
      "share",
      null,
    ],
    [
      "places nowhere the reader is not a member",
      {
        space: STRANGER,
        current: N,
        next: N,
        placed: "none",
        activate: "forbidden",
        shareable: true,
      },
      true,
      "none",
      "activate",
    ],
    [
      "places nothing into the home",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "none",
        activate: "forbidden",
        shareable: true,
        home: TEAM.id,
      },
      true,
      "none",
      "activate",
    ],
    [
      "places nothing twice: a placement off waits on its members",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "optOut",
        activate: "forbidden",
        shareable: true,
      },
      true,
      "none",
      "activate",
    ],
    [
      "places nothing into a personal space",
      {
        space: ME,
        current: N,
        next: N,
        placed: "none",
        activate: "not_offered",
        shareable: true,
      },
      true,
      "none",
      "notOffered",
    ],
    [
      "switches a personal space back on under a chosen offer reaching it",
      {
        space: ME,
        current: N,
        next: A,
        placed: "none",
        activate: "not_offered",
      },
      true,
      "activate",
      null,
    ],
    // Unticking.
    [
      "opts a space out of an offer reaching it",
      {
        space: TEAM,
        current: E,
        next: E,
        placed: "own",
        deactivate: "allowed",
        shareable: true,
      },
      false,
      "deactivate",
      null,
    ],
    [
      "takes a share away from a space no offer reaches",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "own",
        deactivate: "forbidden",
        shareable: true,
      },
      false,
      "remove",
      null,
    ],
    [
      "lets the recipient take a share away",
      { space: TEAM, current: N, next: N, placed: "own", deactivate: "allowed" },
      false,
      "remove",
      null,
    ],
    [
      "switches the home off, never takes it away",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "home",
        deactivate: "allowed",
        shareable: true,
        home: TEAM.id,
      },
      false,
      "deactivate",
      null,
    ],
    [
      "refuses a switch-off the server refuses",
      {
        space: TEAM,
        current: N,
        next: N,
        placed: "home",
        deactivate: "forbidden",
        home: TEAM.id,
      },
      false,
      "none",
      "deactivate",
    ],
    [
      "opts a personal space out of a chosen offer reaching it",
      { space: ME, current: N, next: E, placed: "none" },
      false,
      "deactivate",
      null,
    ],
    [
      "refuses a personal space the chosen audience does not reach",
      {
        space: ME,
        current: A,
        next: N,
        placed: "offer",
        activate: "allowed",
        deactivate: "allowed",
      },
      true,
      "none",
      "notOffered",
    ],
    [
      "refuses a space without a verdict, blaming nothing",
      { space: TEAM, current: N, next: N, placed: "none" },
      true,
      "none",
      null,
    ],
  ];

  for (const [label, c, active, verb, refusal] of cases) {
    it(label, () => {
      const pkg = row({
        org_offer: standing(c.current),
        home_space_id: c.home ?? "spc_home",
        home_shareable: c.shareable ?? false,
        placements: placed(c.space, c.placed),
        activation:
          c.activate || c.deactivate
            ? [
                {
                  spaceId: c.space.id,
                  activate: c.activate ?? "forbidden",
                  deactivate: c.deactivate ?? "forbidden",
                },
              ]
            : [],
      });
      expect(spaceVerb(pkg, c.space, c.next, active)).toEqual({ verb, refusal });
    });
  }
});

describe("audienceSpaceRows and audienceSpaceChanges", () => {
  const OTHER: AudienceSpace = {
    id: "spc_other",
    name: "Autre",
    ...TILE,
    personal: false,
    member: true,
  };
  const base = row({
    activation: [
      { spaceId: TEAM.id, ...ALLOWED },
      { spaceId: OTHER.id, activate: "forbidden", deactivate: "forbidden" },
      { spaceId: ME.id, activate: "not_offered", deactivate: "allowed" },
    ],
  });

  it("puts the working space first", () => {
    const rows = audienceSpaceRows(base, [TEAM, OTHER, ME], N, {}, NONE, { workingSpaceId: ME.id });
    expect(rows.map((entry) => entry.id)).toEqual([ME.id, TEAM.id, OTHER.id]);
  });

  it("sends nothing when the audience alone is chosen", () => {
    const rows = audienceSpaceRows(base, [TEAM, OTHER, ME], E, {}, NONE);
    expect(audienceSpaceChanges(rows)).toEqual([]);
    expect(rows.find((entry) => entry.id === TEAM.id)).toMatchObject({
      active: true,
      viaOffer: true,
    });
  });

  it("sends a tick away from the projection with its verb, and none for a tick equal to it", () => {
    const rows = audienceSpaceRows(
      base,
      [TEAM, OTHER, ME],
      E,
      {
        [TEAM.id]: false,
        [ME.id]: true,
      },
      NONE,
    );
    expect(audienceSpaceChanges(rows)).toEqual([{ spaceId: TEAM.id, verb: "deactivate" }]);
    expect(rows.find((entry) => entry.id === TEAM.id)?.viaOffer).toBe(false);
  });

  it("ignores a tick on a space the reader may not change", () => {
    const rows = audienceSpaceRows(
      base,
      [TEAM, OTHER, ME],
      N,
      {
        [OTHER.id]: true,
        [ME.id]: true,
      },
      NONE,
    );
    expect(audienceSpaceChanges(rows)).toEqual([]);
  });

  it("places a ticked space the reader may only share into", () => {
    const rows = audienceSpaceRows(
      { ...base, home_shareable: true },
      [OTHER],
      N,
      {
        [OTHER.id]: true,
      },
      NONE,
    );
    expect(audienceSpaceChanges(rows)).toEqual([{ spaceId: OTHER.id, verb: "share" }]);
  });

  it("still activates a team space when the administrators' audience is chosen from it", () => {
    // « Activer » from a team space ticks it; the admins' offer does not reach it, so it is a write.
    const rows = audienceSpaceRows(base, [TEAM, ME], A, { [TEAM.id]: true }, NONE, {
      workingSpaceId: TEAM.id,
    });
    expect(audienceSpaceChanges(rows)).toEqual([{ spaceId: TEAM.id, verb: "activate" }]);
  });

  it("sends only what a retry still lacks once the audience and part of the spaces are saved", () => {
    const saved = row({
      ...base,
      org_offer: E,
      placements: [
        { space_id: TEAM.id, via: "shared", state: "inactive", shared_by: null },
        { space_id: ME.id, via: "organization", state: "active", shared_by: null },
      ],
    });
    const rows = audienceSpaceRows(
      saved,
      [TEAM, ME],
      E,
      {
        [TEAM.id]: false,
        [ME.id]: false,
      },
      NONE,
    );
    expect(audienceSpaceChanges(rows)).toEqual([{ spaceId: ME.id, verb: "deactivate" }]);
  });

  it("reads each space's placement, home and sharer", () => {
    const pkg = row({
      home_space_id: TEAM.id,
      placements: [
        { space_id: TEAM.id, via: "home", state: "active", shared_by: null },
        { space_id: OTHER.id, via: "shared", state: "inactive", shared_by: { name: "Bob" } },
      ] as LibraryPlacement[],
    });
    const [team, other] = audienceSpaceRows(pkg, [TEAM, OTHER], N, {}, NONE);
    expect(team).toMatchObject({ home: true, placed: true, active: true });
    expect(other).toMatchObject({ home: false, placed: true, active: false, sharedBy: "Bob" });
  });

  describe("« Retirer » on a placement left off", () => {
    const off = (overrides: Partial<Row> = {}) =>
      row({
        home_shareable: true,
        placements: [{ space_id: OTHER.id, via: "shared", state: "inactive", shared_by: null }],
        activation: [{ spaceId: OTHER.id, activate: "forbidden", deactivate: "forbidden" }],
        ...overrides,
      });
    const cases: [string, Row, OrgOffer, Record<string, boolean>, boolean, boolean][] = [
      // label, package, chosen audience, ticks, removable, emits `remove` when marked
      ["the sharer may take it away", off(), N, {}, true, true],
      [
        "the recipient may take it away",
        off({
          home_shareable: false,
          activation: [{ spaceId: OTHER.id, activate: "forbidden", deactivate: "allowed" }],
        }),
        N,
        {},
        true,
        true,
      ],
      ["nobody else may", off({ home_shareable: false }), N, {}, false, false],
      ["an offer reaching it keeps it: the placement is the opt-out", off(), E, {}, false, false],
      [
        "a running placement is unticked instead",
        off({
          placements: [{ space_id: OTHER.id, via: "shared", state: "active", shared_by: null }],
        }),
        N,
        {},
        false,
        false,
      ],
      [
        "a tick back on cancels the mark",
        off({ activation: [{ spaceId: OTHER.id, activate: "allowed", deactivate: "forbidden" }] }),
        N,
        { [OTHER.id]: true },
        true,
        false,
      ],
    ];
    for (const [label, pkg, next, ticks, mayRemove, emits] of cases) {
      it(label, () => {
        const [entry] = audienceSpaceRows(pkg, [OTHER], next, ticks, new Set([OTHER.id]));
        expect(entry?.removable).toBe(mayRemove);
        expect(entry?.removing).toBe(emits);
        expect(
          audienceSpaceChanges(audienceSpaceRows(pkg, [OTHER], next, ticks, new Set([OTHER.id]))),
        ).toEqual(
          emits
            ? [{ spaceId: OTHER.id, verb: "remove" }]
            : ticks[OTHER.id]
              ? [{ spaceId: OTHER.id, verb: "activate" }]
              : [],
        );
      });
    }

    it("sends nothing for a removable placement left unmarked", () => {
      const rows = audienceSpaceRows(off(), [OTHER], N, {}, NONE);
      expect(rows[0]).toMatchObject({ removable: true, removing: false });
      expect(audienceSpaceChanges(rows)).toEqual([]);
    });
  });
});

describe("narrowing « Tous les espaces d'équipe »", () => {
  const OTHER: AudienceSpace = { ...TEAM, id: "spc_other", name: "Autre" };
  const STRANGER: AudienceSpace = { ...TEAM, id: "spc_stranger", member: false };
  const offered = row({
    org_offer: T,
    home_shareable: true,
    placements: [
      { space_id: TEAM.id, via: "organization", state: "active", shared_by: null },
      { space_id: OTHER.id, via: "organization", state: "inactive", shared_by: null },
      { space_id: STRANGER.id, via: "organization", state: "active", shared_by: null },
      { space_id: ME.id, via: "organization", state: "active", shared_by: null },
    ],
    activation: [TEAM, OTHER, STRANGER].map((space) => ({ spaceId: space.id, ...ALLOWED })),
  });
  const SPACES = [TEAM, OTHER, STRANGER, ME];

  it("ticks every team space the offer placed it in, running or switched off, never a personal one", () => {
    expect(ticksAfterNarrowingTeams(offered, SPACES, {})).toEqual({
      [TEAM.id]: true,
      [OTHER.id]: true,
      [STRANGER.id]: true,
    });
  });

  it("leaves a space the reader already ticked or unticked as they chose", () => {
    // Unticked « Tous », unticked Autre, ticked « Tous » again, unticked it again.
    expect(ticksAfterNarrowingTeams(offered, SPACES, { [OTHER.id]: false })).toEqual({
      [TEAM.id]: true,
      [OTHER.id]: false,
      [STRANGER.id]: true,
    });
  });

  it("keeps each ticked space as a real placement, on or off as the space left it", () => {
    const rows = audienceSpaceRows(
      offered,
      SPACES,
      N,
      ticksAfterNarrowingTeams(offered, SPACES, {}),
      NONE,
    );
    const byId = new Map(rows.map((entry) => [entry.id, entry]));
    expect(byId.get(TEAM.id)).toMatchObject({
      projected: false,
      active: true,
      keptOff: false,
      verb: "keep",
    });
    // Switched off there: kept switched off, never turned back on by the save.
    expect(byId.get(OTHER.id)).toMatchObject({
      projected: false,
      active: true,
      keptOff: true,
      verb: "keep",
    });
    // Not a member: nothing places it there, it leaves with the offer.
    expect(byId.get(STRANGER.id)).toMatchObject({
      projected: false,
      active: false,
      verb: "none",
      refusal: "notPlaced",
    });
    expect(audienceSpaceChanges(rows)).toEqual([
      { spaceId: TEAM.id, verb: "keep" },
      { spaceId: OTHER.id, verb: "keep" },
    ]);
  });

  it("keeps a switched-off space ticked later on, never shares it anew", () => {
    const [entry] = audienceSpaceRows(offered, [OTHER], N, { [OTHER.id]: true }, NONE);
    expect(entry).toMatchObject({ verb: "keep", keptOff: true });
    const [left] = audienceSpaceRows(offered, [OTHER], N, {}, NONE);
    expect(left).toMatchObject({ active: false, keptOff: false, placed: false });
  });

  it("warns on the team axis only for a running space that keeps no tick", () => {
    const kept = audienceSpaceRows(offered, [TEAM], N, { [TEAM.id]: true }, NONE);
    expect(narrowingWarnings(T, N, kept, offered)).toEqual({ personal: false, teams: false });
    const dropped = audienceSpaceRows(offered, [TEAM], N, { [TEAM.id]: false }, NONE);
    expect(narrowingWarnings(T, N, dropped, offered)).toEqual({ personal: false, teams: true });
    // A space the reader cannot keep is dropped whatever the ticks.
    const stranger = audienceSpaceRows(offered, [STRANGER], N, { [STRANGER.id]: true }, NONE);
    expect(narrowingWarnings(T, N, stranger, offered).teams).toBe(true);
    // A switched-off space stops nothing: dropping it does not warn.
    const off = audienceSpaceRows(offered, [OTHER], N, {}, NONE);
    expect(narrowingWarnings(T, N, off, offered).teams).toBe(false);
  });

  it("warns on the personal axis whenever it narrows", () => {
    expect(narrowingWarnings(E, { ...E, personal_spaces: "admins" }, [], offered)).toEqual({
      personal: true,
      teams: false,
    });
    expect(narrowingWarnings(A, E, [], offered)).toEqual({ personal: false, teams: false });
  });

  it("ignores the team spaces' ticks while their list is hidden", () => {
    const rows = audienceSpaceRows(offered, [TEAM, ME], T, { [TEAM.id]: false }, NONE, {
      teamsListed: false,
    });
    expect(audienceSpaceChanges(rows)).toEqual([]);
  });
});

describe("saveSteps", () => {
  const keep = { spaceId: "spc_kept", verb: "keep" } as const;
  const share = { spaceId: "spc_new", verb: "share" } as const;
  const activate = { spaceId: "spc_me", verb: "activate" } as const;

  it("writes the placements that keep it before the offer narrows, every other space after", () => {
    expect(saveSteps(T, A, [share, keep, activate])).toEqual([
      { kind: "space", ...keep },
      { kind: "offer", offer: A },
      { kind: "space", ...share },
      { kind: "space", ...activate },
    ]);
  });

  it("withdraws an offer that reaches nothing, and writes none that did not change", () => {
    expect(saveSteps(T, N, [])).toEqual([{ kind: "offer", offer: null }]);
    expect(saveSteps(A, A, [activate])).toEqual([{ kind: "space", ...activate }]);
    expect(saveSteps(N, N, [])).toEqual([]);
  });
});

describe("anySpaceToggleable", () => {
  it("is true when a verdict allows the switch away from what the space runs", () => {
    expect(
      anySpaceToggleable({
        placements: placed(TEAM, "offer"),
        activation: [{ spaceId: TEAM.id, activate: "forbidden", deactivate: "allowed" }],
        home_shareable: false,
      }),
    ).toBe(true);
  });

  it("is true for a reader holding the share right in the home", () => {
    expect(anySpaceToggleable({ placements: [], activation: [], home_shareable: true })).toBe(true);
  });

  it("is false when every verdict refuses that switch", () => {
    expect(
      anySpaceToggleable({
        placements: placed(TEAM, "offer"),
        activation: [{ spaceId: TEAM.id, activate: "allowed", deactivate: "forbidden" }],
        home_shareable: false,
      }),
    ).toBe(false);
    expect(anySpaceToggleable({ placements: [], activation: [], home_shareable: false })).toBe(
      false,
    );
  });
});
