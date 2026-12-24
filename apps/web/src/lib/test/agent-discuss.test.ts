// SPDX-License-Identifier: Apache-2.0

/** When an agent's main button is « Discuter »: every condition, one line each. */

import { describe, expect, it } from "bun:test";
import { reporter } from "../../test/agent-detail.ts";
import { testSpace } from "../../test/space-context.ts";
import { agentTalk, discussSpaces, type AgentTalk } from "../agent-discuss.ts";

const CHAT = ["chat:read", "chat:write", "mcp:read"];
const TALKS: AgentTalk = {
  interactionMode: "conversation",
  published: true,
  spaceIds: ["spc_a", "spc_b"],
};
const SPACES = [
  testSpace("spc_a", [...CHAT, "agents:run"]),
  testSpace("spc_b", [...CHAT, "agents:run"]),
];
type Where = Parameters<typeof discussSpaces>[1];

const offered = (talk: Partial<AgentTalk> = {}, where: Partial<Where> = {}) =>
  discussSpaces(
    { ...TALKS, ...talk },
    { chatReachable: true, hereSpaceId: null, spaces: SPACES, ...where },
  );

describe("discussSpaces", () => {
  const cases: [string, Partial<AgentTalk>, Partial<Where>, string[]][] = [
    ["every space that fits, across spaces", {}, {}, ["spc_a", "spc_b"]],
    ["the selected space alone", {}, { hereSpaceId: "spc_b" }, ["spc_b"]],
    ["none without the mark", { interactionMode: null }, {}, []],
    ["none where the list does not know the mark", { interactionMode: undefined }, {}, []],
    ["none for an agent never published", { published: false }, {}, []],
    ["none where the chat does not open", {}, { chatReachable: false }, []],
    ["none before the spaces are known", {}, { spaces: undefined }, []],
    ["none for an agent active nowhere", { spaceIds: [] }, {}, []],
    [
      "none where it is off in the selected space",
      { spaceIds: ["spc_a"] },
      { hereSpaceId: "spc_b" },
      [],
    ],
    [
      "not a space where the reader may not run it",
      {},
      { spaces: [testSpace("spc_a", CHAT), SPACES[1]!] },
      ["spc_b"],
    ],
    ...CHAT.map((missing): [string, Partial<AgentTalk>, Partial<Where>, string[]] => [
      `not a space where the chat does not act (no ${missing})`,
      {},
      {
        spaces: [
          testSpace("spc_a", [...CHAT.filter((held) => held !== missing), "agents:run"]),
          SPACES[1]!,
        ],
      },
      ["spc_b"],
    ]),
  ];
  for (const [name, talk, where, expected] of cases) {
    it(`gives ${name}`, () => expect(offered(talk, where)).toEqual(expected));
  }
});

describe("agentTalk", () => {
  const published = (over: Parameters<typeof reporter>[0]) => agentTalk(reporter(over)).published;

  it("reads an agent as published for its readers, its author and a system one", () => {
    expect(published({ definition: "published", version_count: undefined })).toBe(true);
    expect(published({ definition: "draft", version_count: 2 })).toBe(true);
    expect(published({ definition: "draft", version_count: 0, source: "system" })).toBe(true);
  });

  it("reads a draft without a version as not published", () => {
    expect(published({ definition: "draft", version_count: 0 })).toBe(false);
    expect(published({ definition: "draft", version_count: undefined })).toBe(false);
  });
});
