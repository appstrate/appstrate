// SPDX-License-Identifier: Apache-2.0

/**
 * « Activation dans les espaces » lists every space holding a package, the home first, each switch
 * judged by the server's verdict for the flip it would make.
 */

import { describe, expect, it } from "bun:test";
import { activationSpaces, mayManageActivation } from "../activation-spaces.ts";
import type { LibraryPackageItem, LibraryPlacement } from "../../hooks/use-library.ts";

type Cell = LibraryPackageItem["activation"][number];
type Facts = Pick<LibraryPackageItem, "placements" | "activation" | "home_space_id">;

const placement = (space_id: string, state: LibraryPlacement["state"]): LibraryPlacement => ({
  space_id,
  via: "shared",
  state,
  shared_by: null,
});
const may = (
  spaceId: string,
  activate: Cell["activate"],
  deactivate: Cell["deactivate"] = activate,
): Cell => ({
  spaceId,
  activate,
  deactivate,
});
const SPACES = [{ id: "spc_a" }, { id: "spc_home" }, { id: "spc_b" }, { id: "spc_c" }];

const facts = (overrides: Partial<Facts> = {}): Facts => ({
  home_space_id: "spc_home",
  placements: [
    placement("spc_a", "inactive"),
    placement("spc_home", "active"),
    placement("spc_c", "none"),
  ],
  activation: [
    may("spc_a", "allowed"),
    may("spc_home", "allowed", "forbidden"),
    may("spc_b", "not_shareable"),
    may("spc_c", "allowed"),
  ],
  ...overrides,
});

describe("activationSpaces", () => {
  it("lists the spaces holding the package, on or off, the home first", () => {
    const rows = activationSpaces(facts(), SPACES, "spc_a");
    expect(rows.map((row) => row.space.id)).toEqual(["spc_home", "spc_a"]);
    expect(rows[0]).toMatchObject({ active: true, home: true, here: false });
    expect(rows[1]).toMatchObject({ active: false, home: false, here: true });
  });

  it("judges each switch by the flip it would make", () => {
    const [home, other] = activationSpaces(facts(), SPACES, null);
    expect(home).toMatchObject({ allowed: false, refusal: "deactivate" });
    expect(other).toMatchObject({ allowed: true, refusal: null });
  });

  it("says a runtime-bound integration stays on", () => {
    const pkg = facts({ activation: [may("spc_home", "allowed", "runtime_bound")] });
    expect(activationSpaces(pkg, SPACES, null)[0]).toMatchObject({
      allowed: false,
      refusal: "runtimeBound",
    });
  });

  it("leaves out a space the listing does not name", () => {
    expect(activationSpaces(facts(), [{ id: "spc_a" }], null).map((row) => row.space.id)).toEqual([
      "spc_a",
    ]);
  });
});

describe("mayManageActivation", () => {
  it("opens when one held space lets the reader flip its switch", () => {
    expect(mayManageActivation(facts(), SPACES)).toBe(true);
  });

  it("stays shut when no held space does, whatever a space without the package allows", () => {
    const pkg = facts({
      activation: [
        may("spc_a", "forbidden"),
        may("spc_home", "forbidden"),
        may("spc_c", "allowed"),
      ],
    });
    expect(mayManageActivation(pkg, SPACES)).toBe(false);
  });
});
