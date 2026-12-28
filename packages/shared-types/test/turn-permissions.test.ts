// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { turnPermissions, turnUsesDrafts } from "../src/chat/turn-permissions.ts";

const GRANTED = [
  "mcp:read",
  "skills:read",
  "skills:write",
  "skills:delete",
  "agents:read",
  "agents:write",
];

describe("turnPermissions", () => {
  it("keeps every `skills:*` while skill discovery is on", () => {
    const out = turnPermissions(GRANTED, { skillDiscovery: true });
    expect(out).toEqual(GRANTED);
  });

  it("drops every `skills:*`, and nothing else, when discovery is off", () => {
    const out = turnPermissions(GRANTED, { skillDiscovery: false });
    expect(out).toEqual(["mcp:read", "agents:read", "agents:write"]);
  });
});

describe("turnUsesDrafts", () => {
  it("holds with `skills:write`, and only then", () => {
    const writer = new Set(GRANTED);
    const reader = new Set(GRANTED.filter((permission) => permission !== "skills:write"));
    expect(turnUsesDrafts(writer)).toBe(true);
    expect(turnUsesDrafts(reader)).toBe(false);
  });
});
