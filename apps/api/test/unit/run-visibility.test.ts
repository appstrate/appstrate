// SPDX-License-Identifier: Apache-2.0

/** Whose runs a caller may continue: `continuesRun`, over the grants it is judged on. */

import { describe, expect, it } from "bun:test";
import { continuesRun } from "../../src/lib/run-visibility.ts";

const MINE = { userId: "usr_me", endUserId: null };
const THEIRS = { userId: "usr_other", endUserId: null };
const END_USERS = { userId: null, endUserId: "eu_1" };

describe("continuesRun", () => {
  it.each([
    [["agents:run"], false, false],
    [["agents:run", "agents:read"], false, false],
    [["agents:run", "runs:read"], true, false],
    [["agents:run", "agents:read", "runs:read"], true, false],
    [["agents:run", "runs:read-all"], true, false],
    [["agents:run", "agents:read", "runs:read-all"], true, true],
  ])("a member holding %p", (held, own, others) => {
    const permissions = new Set(held);
    const actor = { type: "user", id: "usr_me" } as const;
    expect(continuesRun(permissions, actor, MINE)).toBe(own);
    expect(continuesRun(permissions, actor, THEIRS)).toBe(others);
    expect(continuesRun(permissions, actor, END_USERS)).toBe(others);
  });

  it("an end user continues its own runs", () => {
    const permissions = new Set(["agents:run", "runs:read"]);
    const actor = { type: "end_user", id: "eu_1" } as const;
    expect(continuesRun(permissions, actor, END_USERS)).toBe(true);
    expect(continuesRun(permissions, actor, { userId: null, endUserId: "eu_2" })).toBe(false);
    expect(continuesRun(permissions, actor, MINE)).toBe(false);
  });
});
