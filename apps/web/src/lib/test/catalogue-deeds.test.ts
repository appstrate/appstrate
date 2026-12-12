// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue's deeds on a package: everything that decides where it goes. « Accès » opens for a
 * sharer, a reader who may set the offer, a holder of any placement deed, a reader who may flip a
 * switch somewhere, or a writer in its home who may move its owner.
 */

import { describe, expect, it } from "bun:test";
import {
  catalogueDeeds,
  maySwitchSomewhere,
  NO_CATALOGUE_DEEDS,
  type CatalogueDeedContext,
} from "../catalogue-deeds.ts";
import type { LibraryPackageItem, LibraryPlacement } from "../../hooks/use-library.ts";

/** The team spaces « Accès » lists in these fixtures (`useAudienceSpaceIds`). */
const LISTED: ReadonlySet<string> = new Set(["spc_home", "spc_guest", "spc_other"]);
const LISTED_SPACES = [...LISTED].map((id) => ({ id }));

const ctx = (
  here: string | null,
  spaces: CatalogueDeedContext["spaces"] = LISTED_SPACES,
  grants: CatalogueDeedContext["grants"] = () => false,
): CatalogueDeedContext => ({ here, audienceSpaces: LISTED, spaces, grants });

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
    icon: null,
    source_kind: type === "integration" ? "none" : null,
    type,
    source: "local",
    home_space_id: null,
    home_writable: false,
    access: { all_team_spaces: false, space_ids: [] },
    allowed_actions: [],
    active_by_default: false,
    home_deletable: false,
    placements,
    activation: [],
    used_by_agents: 0,
    ...overrides,
  };
}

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
    expect(catalogueDeeds(sharer(), ctx("spc_home"))).toEqual({
      audience: true,
      revokeHere: false,
    });
  });

  it("offers no deed to a reader without the home's authority", () => {
    // CONTROL for the case above, on the same placements.
    expect(
      catalogueDeeds(
        packageRow("agent", placements, { home_space_id: "spc_home" }),
        ctx("spc_home"),
      ),
    ).toEqual(NO_CATALOGUE_DEEDS);
  });

  it("lets a sharer remove it from the current space only where it is shared there", () => {
    expect(catalogueDeeds(sharer(), ctx("spc_guest")).revokeHere).toBe(true);
    // Its home is no share: nothing to take out there.
    expect(catalogueDeeds(sharer(), ctx("spc_home")).revokeHere).toBe(false);
  });

  it("lets the recipient remove a placement from the space they stand in, where the switch may", () => {
    const row = (deactivate: "allowed" | "forbidden") =>
      packageRow("agent", placements, {
        activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate }],
      });
    expect(catalogueDeeds(row("allowed"), ctx("spc_guest")).revokeHere).toBe(true);
    expect(catalogueDeeds(row("forbidden"), ctx("spc_guest")).revokeHere).toBe(false);
  });

  it("offers no removal where an offer reaching every team space would place it again", () => {
    const offered = sharer({
      access: { all_team_spaces: true, space_ids: [] },
    });
    expect(catalogueDeeds(offered, ctx("spc_guest")).revokeHere).toBe(false);
  });

  it("offers no removal in « Tous les espaces »: the dialog removes there", () => {
    const recipient = packageRow("agent", placements, {
      activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate: "allowed" }],
    });
    expect(catalogueDeeds(sharer(), ctx(null)).revokeHere).toBe(false);
    expect(catalogueDeeds(recipient, ctx(null)).revokeHere).toBe(false);
  });
  it("opens « Accès » where a space holding it lets the reader flip its switch, and only there", () => {
    const switchable = packageRow("agent", placements, {
      activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate: "forbidden" }],
    });
    expect(catalogueDeeds(switchable, ctx(null)).audience).toBe(true);
    // CONTROL: the same verdict in a space the reader does not list.
    expect(maySwitchSomewhere(switchable, [])).toBe(false);
    // CONTROL: a space without the package allows nothing to flip.
    const elsewhere = packageRow("agent", [placement("spc_guest", "system", "none")], {
      activation: [{ spaceId: "spc_guest", activate: "allowed", deactivate: "allowed" }],
    });
    expect(maySwitchSomewhere(elsewhere, LISTED_SPACES)).toBe(false);
  });

  it("judges each switch by the flip it would make: on asks to switch off", () => {
    const on = packageRow("agent", [placement("spc_other", "shared", "active")], {
      activation: [{ spaceId: "spc_other", activate: "allowed", deactivate: "forbidden" }],
    });
    expect(maySwitchSomewhere(on, LISTED_SPACES)).toBe(false);
  });

  it("opens « Accès » to a writer of the package in its home, who may move its owner", () => {
    const writer = packageRow("agent", [], { home_space_id: "spc_home", home_writable: true });
    expect(catalogueDeeds(writer, ctx(null)).audience).toBe(true);
    expect(catalogueDeeds({ ...writer, home_writable: false }, ctx(null)).audience).toBe(false);
    expect(catalogueDeeds({ ...writer, source: "system" }, ctx(null)).audience).toBe(false);
  });

  it("moves an integration's home only where that home also grants `integrations:configure`", () => {
    const integration = packageRow("integration", [], {
      home_space_id: "spc_home",
      home_writable: true,
    });
    expect(catalogueDeeds(integration, ctx(null)).audience).toBe(false);
    const configuring = ctx(
      null,
      LISTED_SPACES,
      (space, permission) => space === "spc_home" && permission === "integrations:configure",
    );
    expect(catalogueDeeds(integration, configuring).audience).toBe(true);
  });
});
