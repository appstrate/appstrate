// SPDX-License-Identifier: Apache-2.0

/** Why a search says that nothing can be proposed of an integration with no known tool. */

import { describe, expect, it } from "bun:test";
import { whyNoTool } from "../../../src/services/addable-integrations.ts";

describe("whyNoTool", () => {
  const remote = { source: "remote", account: "connected", pendingTools: 0 } as const;

  it.each([
    [
      "waits for an approval, whatever the account",
      { pendingTools: 2, account: "none" },
      "approval",
    ],
    [
      "declares none, which no account changes",
      { source: "local", account: "none" },
      "declares no",
    ],
    ["was never listed, no account signing in", { account: "none" }, "once an account signs in"],
    [
      "the same, its account expired",
      { account: "needs_reconnection" },
      "once an account signs in",
    ],
  ] as const)("says it when the integration %s", (_, facts, why) => {
    expect(whyNoTool({ ...remote, ...facts })).toContain(why);
  });

  it("says nothing of a remote server a proposal can list", () => {
    for (const account of ["connected", "not_needed"] as const) {
      expect(whyNoTool({ ...remote, account })).toBeNull();
    }
  });
});
