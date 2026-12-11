// SPDX-License-Identifier: Apache-2.0

/**
 * `actInSpace`: an action asked for in another space than the one requests are written in first
 * makes that space the write target, then acts; asked in that space, it acts at once.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/o/acme/s/all/agents" },
});

const { learnOrgSlugs, currentRequestScope } = await import("../../lib/request-scope.ts");
const { setActingSpace } = await import("../../stores/scope-memory-store.ts");
const { actInSpace } = await import("../use-space-action.tsx");

learnOrgSlugs([{ id: "org_1", slug: "acme" }]);

describe("actInSpace under « Tous les espaces »", () => {
  it("makes the picked space the write target, then acts there", () => {
    setActingSpace("org_1", null);
    const switched: string[] = [];
    const writtenIn: (string | null)[] = [];
    actInSpace(
      "spc_picked",
      () => writtenIn.push(currentRequestScope("write").spaceId),
      (spaceId) => {
        switched.push(spaceId);
        setActingSpace("org_1", spaceId);
      },
    );
    expect(switched).toEqual(["spc_picked"]);
    expect(writtenIn).toEqual(["spc_picked"]);
    // A read of the page still names no space.
    expect(currentRequestScope("read").spaceId).toBeNull();
  });

  it("acts at once when the space is already the write target", () => {
    setActingSpace("org_1", "spc_picked");
    const switched: string[] = [];
    let acted = 0;
    actInSpace(
      "spc_picked",
      () => acted++,
      (spaceId) => switched.push(spaceId),
    );
    expect(acted).toBe(1);
    expect(switched).toEqual([]);
  });
});
