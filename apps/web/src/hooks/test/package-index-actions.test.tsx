// SPDX-License-Identifier: Apache-2.0

/**
 * The space a package index's creation chooser acts in: the address's own space, or under
 * « Tous les espaces » the one the click chose and the address carries (`?in=`), never one
 * remembered from an earlier opening. Without a valid space the chooser stays shut.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/o/acme/s/all/skills" } });

const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { learnOrgSlugs } = await import("../../lib/request-scope.ts");
const { usePackageIndexActions } = await import("../use-package-index-actions.tsx");

/** Atelier only reads skills; Studio writes them. */
const SPACES = [
  testSpace("spc_a", ["skills:read"]),
  testSpace("spc_b", ["skills:read", "skills:write"]),
];

type IndexActions = ReturnType<typeof usePackageIndexActions>;

/** What `usePackageIndexActions` answers on the skills index, the address carrying `search`. */
function indexActions(options: {
  spanning: boolean;
  search?: string;
  /** The space the address names when not spanning. */
  spaceId?: string;
}): IndexActions {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
  let actions: IndexActions | undefined;
  function Probe(): null {
    actions = usePackageIndexActions("skill", "Créer");
    return null;
  }
  renderInSpace(<Probe />, {
    spanning: options.spanning,
    queryClient: memberSpaceClient(SPACES),
    rest: "skills",
    search: options.search,
    spaceId: options.spaceId,
    readSpace: false,
  });
  if (!actions) throw new Error("the probe did not render");
  return actions;
}

describe("a package index's creation chooser", () => {
  it("opens in the space the address names when it grants the write", () => {
    const actions = indexActions({ spanning: false, spaceId: "spc_b", search: "?create=skill" });
    expect(actions.canCreate).toBe(true);
    expect(actions.creation.space).toBe("spc_b");
    expect(actions.creation.isOpen).toBe(true);
  });

  it("stays shut in the space the address names when it does not grant the write", () => {
    const actions = indexActions({ spanning: false, spaceId: "spc_a", search: "?create=skill" });
    expect(actions.canCreate).toBe(false);
    expect(actions.creation.space).toBeNull();
    expect(actions.creation.isOpen).toBe(false);
  });

  it("opens under « Tous les espaces » in the space the address carries", () => {
    const actions = indexActions({ spanning: true, search: "?create=skill&in=spc_b" });
    expect(actions.creation.space).toBe("spc_b");
    expect(actions.creation.isOpen).toBe(true);
  });

  it("stays shut under « Tous les espaces » without a space in the address", () => {
    const actions = indexActions({ spanning: true, search: "?create=skill" });
    expect(actions.canCreate).toBe(true);
    expect(actions.creation.space).toBeNull();
    expect(actions.creation.isOpen).toBe(false);
  });

  it("stays shut under « Tous les espaces » for a space that does not grant the write, or is unknown", () => {
    for (const space of ["spc_a", "spc_gone"]) {
      const actions = indexActions({ spanning: true, search: `?create=skill&in=${space}` });
      expect(actions.creation.isOpen).toBe(false);
    }
  });
});
