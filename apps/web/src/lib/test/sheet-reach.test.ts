// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { sheetOpens } from "../sheet-reach.ts";

const ID = "@acme/reporter";

describe("sheetOpens", () => {
  it("opens for a reader the route grants and the library lists the package for", () => {
    expect(sheetOpens({ routeGranted: true, library: new Set([ID]), packageId: ID })).toBe(true);
  });

  it("is closed while the library has not answered", () => {
    expect(sheetOpens({ routeGranted: true, library: undefined, packageId: ID })).toBe(false);
  });

  it("is closed for a package the library does not list for the reader (a runner's agent)", () => {
    expect(
      sheetOpens({ routeGranted: true, library: new Set(["@acme/other"]), packageId: ID }),
    ).toBe(false);
    expect(sheetOpens({ routeGranted: true, library: new Set(), packageId: ID })).toBe(false);
  });

  it("is closed where the route's gate refuses, whatever the library lists", () => {
    expect(sheetOpens({ routeGranted: false, library: new Set([ID]), packageId: ID })).toBe(false);
  });
});
