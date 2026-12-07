// SPDX-License-Identifier: Apache-2.0

/**
 * The dialog an offered agent raises: the integrations its warnings name, shown by the library's
 * display name, with their own offer, when the caller sees the package.
 */

import { describe, it, expect } from "bun:test";
import { offerClosureEntries } from "../org-offer-closure.ts";

describe("offerClosureEntries", () => {
  it("reads the integration id from the warning's field and keeps the required flag", () => {
    const entries = offerClosureEntries(
      [
        { field: "integrations.@acme/slack", required: true },
        { field: "integrations.@acme/gmail", required: false },
      ],
      [
        {
          id: "@acme/slack",
          name: "Slack",
          org_offer: { all_personal_spaces: false, all_team_spaces: true },
          placements: [{ space_id: "spc_x", via: "shared", state: "active", shared_by: null }],
        },
      ],
    );
    expect(entries).toEqual([
      {
        id: "@acme/slack",
        name: "Slack",
        required: true,
        offer: { all_personal_spaces: false, all_team_spaces: true },
        spaceIds: ["spc_x"],
      },
      { id: "@acme/gmail", name: "@acme/gmail", required: false, offer: null, spaceIds: [] },
    ]);
  });
});
