// SPDX-License-Identifier: Apache-2.0

/** The requests of the organization's admin pin, and of returning spaces to it. */

import { describe, expect, it } from "bun:test";
import { orgPinRequest, spacePinResetRequests } from "../org-pin-requests.ts";

describe("orgPinRequest", () => {
  it("splits the integration into its scope and name, the agent kept whole", () => {
    expect(orgPinRequest("@acme/gmail", "@acme/mailer")).toEqual({
      params: { path: { scope: "@acme", name: "gmail", agentPackageId: "@acme/mailer" } },
    });
  });
});

describe("spacePinResetRequests", () => {
  it("sends one deletion of the space's own pin per space, each in its space", () => {
    const params = { path: { packageId: "@acme/gmail", agentPackageId: "@acme/mailer" } };
    expect(spacePinResetRequests("@acme/gmail", "@acme/mailer", ["spc_b", "spc_c"])).toEqual([
      { params, headers: { "X-Space-Id": "spc_b" } },
      { params, headers: { "X-Space-Id": "spc_c" } },
    ]);
  });
});
