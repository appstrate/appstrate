// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { applyScopingHeaders } from "../scoping-headers.ts";

const CURRENT = { "X-Org-Id": "org_a", "X-Space-Id": "spc_1", "X-View-As": "org_role=member" };

/** The headers a request leaves with, `present` being those its call site set. */
function completed(present: Record<string, string>, scoping: Record<string, string> = CURRENT) {
  const headers = new Headers(present);
  applyScopingHeaders(headers, scoping);
  return Object.fromEntries(headers.entries());
}

describe("applyScopingHeaders", () => {
  it("fills every header a request lacks", () => {
    expect(completed({})).toEqual({
      "x-org-id": "org_a",
      "x-space-id": "spc_1",
      "x-view-as": "org_role=member",
    });
  });

  it("keeps the persona on a request that names the previewed organization", () => {
    expect(completed({ "X-Org-Id": "org_a", "X-Space-Id": "spc_1" })["x-view-as"]).toBe(
      "org_role=member",
    );
  });

  it("keeps the persona on another space of the same organization", () => {
    expect(completed({ "X-Org-Id": "org_a", "X-Space-Id": "spc_2" })["x-view-as"]).toBe(
      "org_role=member",
    );
  });

  it("drops the persona on a request that names another organization", () => {
    expect(completed({ "X-Org-Id": "org_b", "X-Space-Id": "spc_9" })).toEqual({
      "x-org-id": "org_b",
      "x-space-id": "spc_9",
    });
  });

  // The address's space belongs to the address's organization: never sent to another one.
  it("takes none of the address's scope on a request naming another organization", () => {
    expect(completed({ "X-Org-Id": "org_b" })).toEqual({ "x-org-id": "org_b" });
  });

  // `400 invalid_view_as`: a persona names no organization of its own.
  it("sends no persona on a request that names no organization, whoever set it", () => {
    expect(completed({}, {})).toEqual({});
    expect(completed({ "X-View-As": "org_role=member" }, {})).toEqual({});
  });
});
