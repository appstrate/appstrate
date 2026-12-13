// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { sheetOpens } from "../sheet-reach.ts";

const ID = "@acme/reporter";

describe("sheetOpens", () => {
  it("opens for a reader the route grants and the library lists the package for", () => {
    expect(sheetOpens({ routeGranted: true, library: new Set([ID]), packageId: ID })).toBe(true);
  });

  it("is closed while the library loads, where it does not list the package, or the route refuses", () => {
    for (const [routeGranted, library] of [
      [true, undefined],
      // A runner's agent: the library does not list it for them.
      [true, new Set(["@acme/other"])],
      [true, new Set<string>()],
      [false, new Set([ID])],
    ] as const) {
      expect(sheetOpens({ routeGranted, library, packageId: ID })).toBe(false);
    }
  });
});
