// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { connectRequestParams } from "../connect-request-params";

describe("connectRequestParams", () => {
  it("names the auth and the request, and keeps what the address already holds", () => {
    expect(connectRequestParams("?connectionMethod=google", "google", "r1").toString()).toBe(
      "connectionMethod=google&connectScopes=google&connectionRequest=r1",
    );
  });

  it("replaces a request already named", () => {
    expect(
      connectRequestParams("?connectScopes=old&connectionRequest=r0", "google", "r1").toString(),
    ).toBe("connectScopes=google&connectionRequest=r1");
  });
});
