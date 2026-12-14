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

/** The destination `usePackageIndexActions` hands its dialogs on the skills index. */
function destination(options: { spanning: boolean; picked?: string }): string | null {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
  let space: string | null | undefined;
  function Probe(): null {
    space = usePackageIndexActions("skill", "Créer").space;
    return null;
  }
  renderInSpace(<Probe />, {
    spanning: options.spanning,
    queryClient: memberSpaceClient(SPACES),
    rest: "skills",
    readSpace: false,
    pageSpace: options.picked ? { pathname: PAGE, spaceId: options.picked } : undefined,
  });
  return space ?? null;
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
