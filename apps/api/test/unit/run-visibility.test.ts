// SPDX-License-Identifier: Apache-2.0

/** The rule on one loaded run: who reads it, and who may continue it (`lib/run-visibility.ts`). */

import { describe, expect, it } from "bun:test";
import { continuesRun, readsRun } from "../../src/lib/run-visibility.ts";

const run = (owner: { userId?: string; endUserId?: string; messageSessionId?: string }) => ({
  userId: null,
  endUserId: null,
  messageSessionId: null,
  ...owner,
});
const MINE = run({ userId: "usr_me" });
const THEIRS = run({ userId: "usr_other" });
const END_USERS = run({ endUserId: "eu_1" });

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
    expect(continuesRun(permissions, actor, run({ endUserId: "eu_2" }))).toBe(false);
    expect(continuesRun(permissions, actor, MINE)).toBe(false);
  });

  it("nobody reads or continues a message by it, its author included", () => {
    const permissions = new Set(["agents:run", "agents:read", "runs:read-all"]);
    const actor = { type: "user", id: "usr_me" } as const;
    const message = run({ userId: "usr_me", messageSessionId: "chat_1" });
    expect(readsRun(permissions, actor, message)).toBe(false);
    expect(continuesRun(permissions, actor, message)).toBe(false);
  });
});
