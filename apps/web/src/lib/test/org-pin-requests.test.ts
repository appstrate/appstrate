// SPDX-License-Identifier: Apache-2.0

/** The requests of the organization's admin pin, and of returning spaces to it. */

import { describe, expect, it } from "bun:test";
import { orgPinRequest, settledPinResets, spacePinResetRequests } from "../org-pin-requests.ts";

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

describe("settledPinResets", () => {
  const answered = (count: number) =>
    ({ status: "fulfilled", value: { data: { schedules_disabled_count: count } } }) as const;

  it("sums the schedules disabled across the spaces that answered, past a refusal", () => {
    const refusal = new Error("refused");
    const outcome = settledPinResets([
      answered(2),
      { status: "rejected", reason: refusal },
      answered(1),
      { status: "rejected", reason: new Error("later") },
    ]);
    expect(outcome.disabled).toBe(3);
    // The first refusal is the one toasted.
    expect(outcome.rejected?.reason).toBe(refusal);
  });

  it("reports no refusal when every space answered", () => {
    expect(settledPinResets([answered(0), answered(4)])).toEqual({
      disabled: 4,
      rejected: undefined,
    });
  });
});
