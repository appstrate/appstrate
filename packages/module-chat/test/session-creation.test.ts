// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation whose first turn has just left is not on the server yet: its detail is not read
 * until the turn is answered.
 */

import { describe, it, expect } from "bun:test";
import {
  isSessionAwaitingCreation,
  setSessionAwaitingCreation,
} from "../src/ui/session-creation.ts";

describe("session creation", () => {
  it("holds a conversation from its first turn leaving to its answer", () => {
    expect(isSessionAwaitingCreation("chs_new")).toBe(false);
    setSessionAwaitingCreation("chs_new", true);
    expect(isSessionAwaitingCreation("chs_new")).toBe(true);
    expect(isSessionAwaitingCreation("chs_other")).toBe(false);
    setSessionAwaitingCreation("chs_new", false);
    expect(isSessionAwaitingCreation("chs_new")).toBe(false);
  });

  it("holds no conversation without an id", () => {
    expect(isSessionAwaitingCreation(null)).toBe(false);
  });
});
