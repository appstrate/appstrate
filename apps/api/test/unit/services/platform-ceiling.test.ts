// SPDX-License-Identifier: Apache-2.0

/** Who holds Appstrate's own tools in a run: every condition, each one alone enough to refuse. */

import { describe, expect, it } from "bun:test";
import type { RunPlatformCeiling } from "@appstrate/db/schema";
import {
  platformCeilingFor,
  readPlatformCeiling,
  type LaunchedFrom,
} from "../../../src/services/platform-ceiling.ts";

const CHAT: RunPlatformCeiling = {
  permissions: ["agents:read"],
  spaceIds: ["spc_mine"],
  chatSessionId: "chs_1",
};
const UNLIMITED: RunPlatformCeiling = { permissions: null, spaceIds: null, chatSessionId: null };

type Launch = Parameters<typeof platformCeilingFor>[0];
const launch = (over: Partial<Launch> = {}): Launch => ({
  savedAgent: true,
  selected: ["get_me"],
  agentHomeSpace: { id: "spc_mine", ownerUserId: "user_1" },
  launchSpaceId: "spc_mine",
  actor: { type: "user", id: "user_1" },
  launchedFrom: { kind: "dashboard" },
  ...over,
});

describe("platformCeilingFor", () => {
  const given: [string, LaunchedFrom, RunPlatformCeiling | null][] = [
    ["the dashboard: no limit but the person's rights", { kind: "dashboard" }, UNLIMITED],
    ["the chat: its conversation's", { kind: "chat", ceiling: CHAT }, CHAT],
    ["a run that holds them: that run's, unchanged", { kind: "run", ceiling: CHAT }, CHAT],
    ["a run that does not: none", { kind: "run", ceiling: null }, null],
    ["anything else: none", { kind: "other" }, null],
  ];
  for (const [name, launchedFrom, ceiling] of given) {
    it(`launched from ${name}`, () => {
      expect(platformCeilingFor(launch({ launchedFrom }))).toEqual(ceiling);
    });
  }

  const refused: [string, Partial<Launch>][] = [
    ["an inline run", { savedAgent: false }],
    ["an agent that selects none", { selected: [] }],
    ["an agent of no space", { agentHomeSpace: null }],
    ["an agent of a team space", { agentHomeSpace: { id: "spc_mine", ownerUserId: null } }],
    ["someone else's agent", { agentHomeSpace: { id: "spc_mine", ownerUserId: "user_2" } }],
    ["the person's agent, launched in another space", { launchSpaceId: "spc_team" }],
    ["an end-user, the same id all the same", { actor: { type: "end_user", id: "user_1" } }],
    ["nobody", { actor: null }],
  ];
  for (const [name, over] of refused) {
    it(`never ${name}, whatever launched it`, () => {
      for (const [, launchedFrom] of given) {
        expect(platformCeilingFor(launch({ ...over, launchedFrom }))).toBeNull();
      }
    });
  }
});

describe("readPlatformCeiling", () => {
  it("reads what a launch stored, and nothing of a value it does not know", () => {
    expect(readPlatformCeiling(CHAT)).toEqual(CHAT);
    expect(readPlatformCeiling(UNLIMITED)).toEqual(UNLIMITED);
    for (const stored of [
      null,
      undefined,
      "all",
      {},
      { permissions: null, spaceIds: null },
      { ...CHAT, spaceIds: "spc_mine" },
      { ...CHAT, wider: true },
    ]) {
      expect(readPlatformCeiling(stored)).toBeNull();
    }
  });
});
