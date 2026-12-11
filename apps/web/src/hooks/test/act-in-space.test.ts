// SPDX-License-Identifier: Apache-2.0

/**
 * `actInSpace`: an action asked for in another space than the one requests are written in first
 * makes that space the write target, then acts; asked in that space, it acts at once. The target
 * is the action's only: once it settles, a write naming no space goes where it went before.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

const location = { pathname: "/o/acme/s/all/agents" };
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] }, location });

const { learnOrgSlugs, currentRequestScope } = await import("../../lib/request-scope.ts");
const { leaseActingSpace, setActingSpace } = await import("../../stores/scope-memory-store.ts");
const { actInSpace } = await import("../use-space-action.tsx");

learnOrgSlugs([{ id: "org_1", slug: "acme" }]);

const writeTarget = () => currentRequestScope("write").spaceId;
/** The switcher of a page that names a target without moving the address (`useSpaceSwitcher`). */
const naming = (spaceId: string) => leaseActingSpace("org_1", spaceId);

describe("actInSpace under « Tous les espaces »", () => {
  beforeEach(() => {
    location.pathname = "/o/acme/s/all/agents";
    setActingSpace("org_1", null);
  });

  it("makes the picked space the write target, then acts there", () => {
    const switched: string[] = [];
    const writtenIn: (string | null)[] = [];
    actInSpace(
      "spc_picked",
      () => writtenIn.push(writeTarget()),
      (spaceId) => {
        switched.push(spaceId);
        return naming(spaceId);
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
      () => {
        acted++;
      },
      (spaceId) => {
        switched.push(spaceId);
        return undefined;
      },
    );
    expect(acted).toBe(1);
    expect(switched).toEqual([]);
  });

  it("settles an act that keeps nothing once it returns: the next write names no space", () => {
    actInSpace("spc_b", () => undefined, naming);
    expect(writeTarget()).toBeNull();
  });

  it("holds a kept target until its release, then forgets it", () => {
    let release = () => {};
    actInSpace("spc_b", (lease) => (release = lease.keep()), naming);
    expect(writeTarget()).toBe("spc_b");
    release();
    expect(writeTarget()).toBeNull();
    // Idempotent: a second release changes nothing.
    setActingSpace("org_1", "spc_other");
    release();
    expect(writeTarget()).toBe("spc_other");
  });

  it("puts back the target from before the first of two overlapping actions", () => {
    const releases: (() => void)[] = [];
    actInSpace("spc_b1", (lease) => releases.push(lease.keep()), naming);
    actInSpace("spc_b2", (lease) => releases.push(lease.keep()), naming);
    expect(writeTarget()).toBe("spc_b2");
    releases[0]!();
    releases[1]!();
    expect(writeTarget()).toBeNull();
  });
});

describe("actInSpace on a package sheet", () => {
  beforeEach(() => {
    location.pathname = "/o/acme/packages/@acme/agent";
    // The sheet's own default: the space it reads in (`PackageSheetBody`).
    setActingSpace("org_1", "spc_read");
  });

  it("launches in B, then a save naming no space goes to the read space, not B", () => {
    let launchedIn: string | null = null;
    let release = () => {};
    actInSpace(
      "spc_b",
      (lease) => {
        release = lease.keep();
        launchedIn = writeTarget();
      },
      naming,
    );
    expect(launchedIn as string | null).toBe("spc_b");
    // The launch settles (sent, or its dialog closed).
    release();
    // The draft save, a definition helper, an access change: none names a space.
    expect(writeTarget()).toBe("spc_read");
  });
});
