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
  homeSpaceId: "spc_a",
  spaceIds: ["spc_a", "spc_b"],
};
const WRITER = [...CHAT, "agents:run", "agents:write"];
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
    ["none without a published version to who may not write it", { published: false }, {}, []],
    [
      "its home alone without a published version to who may write it",
      { published: false },
      { spaces: [testSpace("spc_a", WRITER), testSpace("spc_b", WRITER)] },
      ["spc_a"],
    ],
    [
      "none without a published version where its home is withheld",
      { published: false, homeSpaceId: null },
      { spaces: [testSpace("spc_a", WRITER), testSpace("spc_b", WRITER)] },
      [],
    ],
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
  it("reads the detail's own verdict, not the versions of its draft", () => {
    const prereleased = reporter({ definition: "draft", version_count: 2, published: false });
    expect(agentTalk(prereleased).published).toBe(false);
    // A summary read carries no version count.
    expect(agentTalk(reporter({ version_count: undefined })).published).toBe(true);
  });
});
