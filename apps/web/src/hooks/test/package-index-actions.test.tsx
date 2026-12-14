// SPDX-License-Identifier: Apache-2.0

/**
 * The destination a package index hands its creation chooser and its dialogs: derived from the
 * space the actions act in, never remembered from an earlier opening, so a chooser opened from
 * its address (`?create=`) under « Tous les espaces » acts in the page's space too.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

const PAGE = "/o/acme/s/all/skills";
installSpaStorage({ location: { pathname: PAGE } });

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
  picked?: string;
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
    pageSpace: options.picked ? { pathname: PAGE, spaceId: options.picked } : undefined,
  });
  if (!actions) throw new Error("the probe did not render");
  return actions;
}

/** The destination `usePackageIndexActions` hands its dialogs on the skills index. */
function destination(options: { spanning: boolean; picked?: string }): string | null {
  return indexActions(options).space;
}

describe("a package index's destination", () => {
  it("is the space the address names", () => {
    expect(destination({ spanning: false })).toBe("spc_a");
  });

  it("is the page's space under « Tous les espaces », before any action was chosen", () => {
    expect(destination({ spanning: true, picked: "spc_b" })).toBe("spc_b");
  });

  it("is none under « Tous les espaces » when the page's space does not grant the write", () => {
    expect(destination({ spanning: true, picked: "spc_a" })).toBeNull();
  });
});

/**
 * The dialogs open where the actions act. Under « Tous les espaces » the address names no space
 * and the organization's permission set holds no package write: a grant read there would keep
 * every dialog shut while the menu still offers the deed.
 */
describe("a package index's dialogs", () => {
  it("open in the space the address names when it grants the write", () => {
    const actions = indexActions({ spanning: false, spaceId: "spc_b", search: "?create=skill" });
    expect(actions.canCreate).toBe(true);
    expect(actions.creation.isOpen).toBe(true);
  });

  it("stay shut in the space the address names when it does not grant the write", () => {
    const actions = indexActions({ spanning: false, spaceId: "spc_a", search: "?create=skill" });
    expect(actions.canCreate).toBe(false);
    expect(actions.creation.isOpen).toBe(false);
  });

  it("open under « Tous les espaces » in the page's space granting the write", () => {
    const actions = indexActions({ spanning: true, picked: "spc_b", search: "?create=skill" });
    expect(actions.canCreate).toBe(true);
    expect(actions.creation.isOpen).toBe(true);
  });

  it("stay shut under « Tous les espaces » when the page's space does not grant the write", () => {
    const actions = indexActions({ spanning: true, picked: "spc_a", search: "?create=skill" });
    expect(actions.canCreate).toBe(false);
    expect(actions.creation.isOpen).toBe(false);
  });
});
