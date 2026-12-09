// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue's verdicts: an activation switch reads the server's verdict on the library row
 * (`activation`, judged by `getPackageLibrary` as the routes judge it), and words each refusal by
 * the half that is missing. The deeds read the row's home verdicts; « Accès » opens for a sharer,
 * a reader who may set the offer, or a holder of any placement deed.
 */

import { describe, expect, it } from "bun:test";
import {
  activationGate,
  audienceLineShown,
  audienceActivation,
  catalogueAdd,
  catalogueDeeds,
  catalogueOpenPage,
  homeOpensAudience,
  mayOpenAudience,
  mayRemoveFromSpace,
  pageSpace,
} from "../catalogue-gates.ts";
import type { LibraryPackageItem, LibraryPlacement } from "../../hooks/use-library.ts";

/** The team spaces « Accès » lists in these fixtures (`useAudienceSpaceIds`). */
const LISTED: ReadonlySet<string> = new Set([
  "spc_home",
  "spc_guest",
  "spc_new",
  "spc_other",
  "spc_a",
]);

function placement(
  space_id: string,
  via: LibraryPlacement["via"],
  state: LibraryPlacement["state"],
): LibraryPlacement {
  return { space_id, via, state, shared_by: null };
}

function packageRow(
  type: LibraryPackageItem["type"],
  placements: LibraryPlacement[],
  overrides: Partial<LibraryPackageItem> = {},
): LibraryPackageItem {
  return {
    id: "@org/example",
    name: "Example",
    description: "",
    type,
    source: "local",
    home_space_id: null,
    home_writable: false,
    access: { all_personal_spaces: false, all_team_spaces: false, space_ids: [] },
    allowed_actions: [],
    active_by_default: false,
    home_deletable: false,
    placements,
    activation: [],
    ...overrides,
  };
}

const ALLOWED = { allowed: true, refusal: null };

describe("activationGate", () => {
  const pkg = packageRow("agent", [placement("spc_a", "home", "active")], {
    activation: [
      { spaceId: "spc_a", activate: "allowed", deactivate: "forbidden" },
      { spaceId: "spc_b", activate: "not_shareable", deactivate: "not_shareable" },
      { spaceId: "spc_p", activate: "not_offered", deactivate: "allowed" },
    ],
  });

  it("reads the verdict of the direction asked, in the target space", () => {
    expect(activationGate(pkg, "spc_a", true)).toEqual(ALLOWED);
    expect(activationGate(pkg, "spc_a", false)).toEqual({ allowed: false, refusal: "deactivate" });
  });

  it("blames the home's share right when the package is not placed there", () => {
    expect(activationGate(pkg, "spc_b", true)).toEqual({ allowed: false, refusal: "notPlaced" });
  });

  it("blames the missing organization offer in a personal space", () => {
    expect(activationGate(pkg, "spc_p", true)).toEqual({ allowed: false, refusal: "notOffered" });
    expect(activationGate(pkg, "spc_p", false)).toEqual(ALLOWED);
  });

  it("words a missing grant by direction", () => {
    const off = packageRow("agent", [], {
      activation: [{ spaceId: "spc_c", activate: "forbidden", deactivate: "allowed" }],
    });
    expect(activationGate(off, "spc_c", true)).toEqual({ allowed: false, refusal: "activate" });
    expect(activationGate(off, "spc_c", false)).toEqual(ALLOWED);
  });

  it("names a runtime-bound integration's refusal, not a missing grant", () => {
    const bound = packageRow("integration", [], {
      activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "runtime_bound" }],
    });
    expect(activationGate(bound, "spc_a", false)).toEqual({
      allowed: false,
      refusal: "runtimeBound",
    });
  });

  it("refuses a space the row has no verdict for, blaming nobody", () => {
    expect(activationGate(pkg, "spc_unknown", true)).toEqual({ allowed: false, refusal: null });
  });
});

describe("catalogueDeeds", () => {
  const placements = [
    placement("spc_home", "home", "active"),
    placement("spc_guest", "shared", "inactive"),
    placement("spc_other", "shared", "active"),
  ];
  const sharer = (overrides: Partial<LibraryPackageItem> = {}) =>
    packageRow("agent", placements, {
      home_space_id: "spc_home",
      home_writable: true,
      allowed_actions: ["choose_spaces"],
      ...overrides,
    });

  it("offers the access dialog to a reader with the home's authority", () => {
    expect(catalogueDeeds(sharer(), "spc_home", LISTED)).toEqual({
      audience: true,
      revokeHere: false,
    });
  });

  it("offers no deed to a reader without the home's authority", () => {
    // CONTROL for the case above, on the same placements.
    expect(
      catalogueDeeds(
        packageRow("agent", placements, { home_space_id: "spc_home" }),
        "spc_home",
        LISTED,
      ),
    ).toEqual({ audience: false, revokeHere: false });
  });

  it("lets a sharer remove it from the current space only where it is shared there", () => {
    expect(catalogueDeeds(sharer(), "spc_guest", LISTED).revokeHere).toBe(true);
    // Its home is no share: nothing to take out there.
    expect(catalogueDeeds(sharer(), "spc_home", LISTED).revokeHere).toBe(false);
  });

  it("lets the recipient remove a placement from the space they stand in, where the switch may", () => {
    const row = (deactivate: "allowed" | "forbidden") =>
      packageRow("agent", placements, {
        activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate }],
      });
    expect(catalogueDeeds(row("allowed"), "spc_guest", LISTED).revokeHere).toBe(true);
    expect(catalogueDeeds(row("forbidden"), "spc_guest", LISTED).revokeHere).toBe(false);
  });

  it("offers no removal where an offer reaching every team space would place it again", () => {
    const offered = sharer({
      access: { all_personal_spaces: false, all_team_spaces: true, space_ids: [] },
    });
    expect(catalogueDeeds(offered, "spc_guest", LISTED).revokeHere).toBe(false);
  });

  it("offers no removal in « Tous les espaces »: the dialog removes there", () => {
    const recipient = packageRow("agent", placements, {
      activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate: "allowed" }],
    });
    expect(catalogueDeeds(sharer(), null, LISTED).revokeHere).toBe(false);
    expect(catalogueDeeds(recipient, null, LISTED).revokeHere).toBe(false);
  });
});

describe("pageSpace", () => {
  const placement = (overrides: Partial<Parameters<typeof pageSpace>[0]> = {}) => ({
    here: null,
    activeIn: [] as string[],
    inactiveIn: [] as string[],
    homeSpaceId: null,
    ...overrides,
  });

  it("opens in the current space only when it holds the package", () => {
    expect(pageSpace(placement({ here: "inactive" }), [], "spc_a")).toBe("spc_a");
    expect(pageSpace(placement({ activeIn: ["spc_b"] }), ["spc_b"], "spc_a")).toBeNull();
  });

  it("prefers, with no current space, an enterable space it runs in, then one it is placed in, then its home", () => {
    const enterable = ["spc_a", "spc_b", "spc_h"];
    expect(
      pageSpace(
        placement({ activeIn: ["spc_x", "spc_b"], inactiveIn: ["spc_a"], homeSpaceId: "spc_h" }),
        enterable,
        null,
      ),
    ).toBe("spc_b");
    expect(
      pageSpace(placement({ inactiveIn: ["spc_a"], homeSpaceId: "spc_h" }), enterable, null),
    ).toBe("spc_a");
    expect(pageSpace(placement({ homeSpaceId: "spc_h" }), enterable, null)).toBe("spc_h");
  });

  it("finds nothing when no enterable space holds it", () => {
    expect(
      pageSpace(placement({ activeIn: ["spc_x"], homeSpaceId: "spc_y" }), ["spc_a"], null),
    ).toBeNull();
  });
});

describe("catalogueOpenPage", () => {
  const held = { here: null, activeIn: ["spc_b"], inactiveIn: [], homeSpaceId: null };
  const nowhere = { here: null, activeIn: [], inactiveIn: [], homeSpaceId: null };
  const skill = packageRow("skill", []);

  it("enters the space holding it in « Tous les espaces », the working one hidden", () => {
    expect(catalogueOpenPage(skill, held, ["spc_a", "spc_b"], null, "spc_a")).toBe(
      "/skills/@org/example?enterSpace=spc_b",
    );
  });

  it("stays in the working space when that is the one holding it", () => {
    expect(catalogueOpenPage(skill, held, ["spc_b"], null, "spc_b")).toBe("/skills/@org/example");
  });

  it("offers no page held nowhere the reader enters, but a system package's", () => {
    expect(catalogueOpenPage(skill, nowhere, ["spc_a"], null, "spc_a")).toBeNull();
    expect(
      catalogueOpenPage({ ...skill, source: "system" }, nowhere, ["spc_a"], null, "spc_a"),
    ).toBe("/skills/@org/example");
  });
});

describe("mayRemoveFromSpace", () => {
  const verdicts = (deactivate: "allowed" | "forbidden") => [
    { spaceId: "spc_home", activate: "allowed" as const, deactivate: "allowed" as const },
    { spaceId: "spc_guest", activate: "allowed" as const, deactivate },
  ];
  const placements = [
    placement("spc_home", "home", "active"),
    placement("spc_guest", "shared", "inactive"),
    placement("spc_sys", "system", "active"),
  ];

  it("is open where someone else placed the package and the caller may switch it off", () => {
    const row = packageRow("skill", placements, { activation: verdicts("allowed") });
    expect(mayRemoveFromSpace(row, "spc_guest")).toBe(true);
  });

  it("follows the switch's deactivation verdict: refused there, refused here", () => {
    const row = packageRow("skill", placements, { activation: verdicts("forbidden") });
    expect(mayRemoveFromSpace(row, "spc_guest")).toBe(false);
  });

  it("is open to the home's sharer wherever a placement stands, whatever the switch's verdict", () => {
    const row = packageRow(
      "skill",
      [...placements, placement("spc_offer", "organization", "active")],
      {
        allowed_actions: ["choose_spaces"],
        activation: verdicts("forbidden"),
      },
    );
    expect(mayRemoveFromSpace(row, "spc_guest")).toBe(true);
    expect(mayRemoveFromSpace(row, "spc_home")).toBe(false);
  });

  it("leaves an offer placement alone unless the caller counts it (the offer would place it again)", () => {
    const row = packageRow("skill", [placement("spc_offer", "organization", "active")], {
      activation: [{ spaceId: "spc_offer", activate: "allowed", deactivate: "allowed" }],
    });
    expect(mayRemoveFromSpace(row, "spc_offer")).toBe(false);
    expect(mayRemoveFromSpace(row, "spc_offer", ["shared", "organization"])).toBe(true);
  });

  it("is closed at home, for a system package, and for a space the package is not in", () => {
    const row = packageRow("skill", placements, {
      activation: [
        ...verdicts("allowed"),
        { spaceId: "spc_sys", activate: "allowed", deactivate: "allowed" },
        { spaceId: "spc_none", activate: "allowed", deactivate: "allowed" },
      ],
    });
    expect(mayRemoveFromSpace(row, "spc_home")).toBe(false);
    expect(mayRemoveFromSpace(row, "spc_sys")).toBe(false);
    expect(mayRemoveFromSpace(row, "spc_none")).toBe(false);
    expect(mayRemoveFromSpace(row, null)).toBe(false);
  });
});

describe("mayOpenAudience", () => {
  const refused = { activate: "forbidden", deactivate: "forbidden" } as const;
  const placements = [
    placement("spc_home", "home", "active"),
    placement("spc_guest", "shared", "inactive"),
  ];
  const row = (overrides: Partial<LibraryPackageItem>) =>
    packageRow("agent", placements, {
      activation: [
        { spaceId: "spc_home", ...refused },
        { spaceId: "spc_guest", ...refused },
        { spaceId: "spc_new", ...refused },
      ],
      ...overrides,
    });

  it("opens for a sharer or a reader who may set the offer, whatever the placement verdicts", () => {
    expect(mayOpenAudience(row({ allowed_actions: ["choose_spaces"] }), LISTED)).toBe(true);
    expect(mayOpenAudience(row({ allowed_actions: ["set_axes"] }), LISTED)).toBe(true);
  });

  it("stays closed for a reader who may only edit the package: moving its home is no access deed", () => {
    expect(mayOpenAudience(row({ home_writable: true }), LISTED)).toBe(false);
  });

  it("opens for a placement-only reader: switch on, switch off, or take a share out", () => {
    /** The row with `spaceId`'s verdicts replaced by `verdict`. */
    const allowing = (
      spaceId: string,
      verdict: Partial<LibraryPackageItem["activation"][number]>,
    ) =>
      row({
        activation: ["spc_home", "spc_guest", "spc_new"].map((id) =>
          id === spaceId ? { spaceId: id, ...refused, ...verdict } : { spaceId: id, ...refused },
        ),
      });
    // Switch it on where it does not run yet.
    expect(mayOpenAudience(allowing("spc_new", { activate: "allowed" }), LISTED)).toBe(true);
    // Switch it off where it runs.
    expect(mayOpenAudience(allowing("spc_home", { deactivate: "allowed" }), LISTED)).toBe(true);
    // Take out a share left off (its switch on refused).
    expect(mayOpenAudience(allowing("spc_guest", { deactivate: "allowed" }), LISTED)).toBe(true);
  });

  it("stays closed when the only deed is in a space « Accès » does not list", () => {
    // The reader's own personal space: offered to every personal space, they may switch it off
    // there, yet the dialog lists team spaces only and would open with nothing to change.
    const ownPersonal = row({
      activation: [
        { spaceId: "spc_home", ...refused },
        { spaceId: "spc_mine", activate: "forbidden", deactivate: "allowed" },
      ],
      placements: [...placements, placement("spc_mine", "organization", "active")],
    });
    expect(mayOpenAudience(ownPersonal, LISTED)).toBe(false);
    // CONTROL: the same deed in a listed space opens it.
    expect(mayOpenAudience(ownPersonal, new Set([...LISTED, "spc_mine"]))).toBe(true);
  });

  it("stays closed for a reader with neither, or a verdict that changes nothing", () => {
    expect(mayOpenAudience(row({}), LISTED)).toBe(false);
    // Switching it on where it already runs is no deed.
    expect(
      mayOpenAudience(
        row({
          activation: [{ spaceId: "spc_home", activate: "allowed", deactivate: "forbidden" }],
        }),
        LISTED,
      ),
    ).toBe(false);
  });
});

describe("audienceLineShown", () => {
  const none = packageRow("agent", []);
  it("is false for a package not offered, not default and with no deed", () => {
    expect(audienceLineShown(none, LISTED)).toBe(false);
  });
  it("is false when every activation is refused", () => {
    const refused = packageRow("agent", [], {
      activation: [{ spaceId: "spc_a", activate: "forbidden", deactivate: "forbidden" }],
    });
    expect(audienceLineShown(refused, LISTED)).toBe(false);
  });
  it("is true for an organization offer", () => {
    const offered = packageRow("agent", [], {
      access: { all_personal_spaces: true, all_team_spaces: false, space_ids: [] },
    });
    expect(audienceLineShown(offered, LISTED)).toBe(true);
  });
  it("is true for a deployment default", () => {
    expect(audienceLineShown(packageRow("agent", [], { active_by_default: true }), LISTED)).toBe(
      true,
    );
  });
  it("is true where the reader may open « Accès »", () => {
    expect(
      audienceLineShown(packageRow("agent", [], { allowed_actions: ["set_axes"] }), LISTED),
    ).toBe(true);
  });
});

describe("homeOpensAudience", () => {
  it("opens for each home verdict alone, and for none without one", () => {
    expect(homeOpensAudience(packageRow("agent", [], { allowed_actions: ["set_axes"] }))).toBe(
      true,
    );
    expect(homeOpensAudience(packageRow("agent", [], { allowed_actions: ["choose_spaces"] }))).toBe(
      true,
    );
    expect(homeOpensAudience(packageRow("agent", [], { home_writable: true }))).toBe(false);
    expect(homeOpensAudience(packageRow("agent", []))).toBe(false);
  });
});

describe("catalogueAdd", () => {
  const verdict = (activate: LibraryPackageItem["activation"][number]["activate"]) => [
    { spaceId: "spc_new", activate, deactivate: "forbidden" as const },
  ];
  const running = [placement("spc_home", "home", "active")];

  it("asks the audience of an offerer while no offer is set: on a refusal, or before a first use", () => {
    const offerer = { allowed_actions: ["set_axes" as const] };
    expect(
      catalogueAdd(
        packageRow("agent", running, { ...offerer, activation: verdict("not_offered") }),
        "spc_new",
      ),
    ).toBe("audience");
    expect(
      catalogueAdd(
        packageRow("agent", [], { ...offerer, activation: verdict("allowed") }),
        "spc_new",
      ),
    ).toBe("audience");
  });

  it("activates where the switch is allowed and the audience is settled or already in use", () => {
    expect(
      catalogueAdd(
        packageRow("agent", running, {
          allowed_actions: ["set_axes"],
          activation: verdict("allowed"),
        }),
        "spc_new",
      ),
    ).toBe("activate");
    expect(
      catalogueAdd(
        packageRow("agent", [], {
          allowed_actions: ["set_axes"],
          access: { all_personal_spaces: false, all_team_spaces: true, space_ids: [] },
          activation: verdict("allowed"),
        }),
        "spc_new",
      ),
    ).toBe("activate");
  });

  it("offers nothing to a reader who may neither switch it on nor set the offer", () => {
    expect(
      catalogueAdd(packageRow("agent", running, { activation: verdict("not_offered") }), "spc_new"),
    ).toBeNull();
    expect(catalogueAdd(packageRow("agent", running, { activation: [] }), "spc_new")).toBeNull();
  });
});

describe("audienceActivation", () => {
  it("activates where « Ajouter » opened « Accès », for that package only", () => {
    const added = { packageId: "@org/example", spaceId: "spc_b" };
    expect(audienceActivation(added, "@org/example")).toEqual({ spaceId: "spc_b" });
    expect(audienceActivation(added, "@org/other")).toBeUndefined();
  });

  it("only edits the access when « Accès » was opened any other way", () => {
    expect(audienceActivation(null, "@org/example")).toBeUndefined();
  });
});
