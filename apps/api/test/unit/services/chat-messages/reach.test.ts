// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { reachOf } from "../../../../src/services/chat-messages/reach.ts";
import { reachableSpace } from "./reachable-space.ts";

const CHAT = ["chat:read", "chat:write", "mcp:read"];
const NO_SELECTION = { skillDiscovery: true, pinnedSkills: [] };

const reach = (
  reachable: ReturnType<typeof reachableSpace>[],
  over: { spaceId?: string; restricted?: boolean } = {},
) =>
  reachOf(
    { reachable, orgHalf: new Set() },
    { spaceId: null, restricted: false, selection: NO_SELECTION, ...over },
  );

describe("reachOf", () => {
  it("acts in every space where its author may write to the chat", () => {
    const read = reachableSpace({ id: "spc_read", permissions: ["chat:read"] });
    const both = ["spc_a", "spc_b"].map((id) => reachableSpace({ id, permissions: CHAT }));
    expect(reach([read, ...both]).spaces.map(({ id }) => id)).toEqual(["spc_a", "spc_b"]);
  });

  it("acts in its origin alone once limited to it, and nowhere once that one is lost", () => {
    const both = ["spc_a", "spc_b"].map((id) => reachableSpace({ id, permissions: CHAT }));
    const limited = { spaceId: "spc_b", restricted: true };
    expect(reach(both, limited).spaces.map(({ id }) => id)).toEqual(["spc_b"]);
    expect(() => reach([both[0]!], limited)).toThrow("limited to its origin space");
  });

  it("is refused to who may act nowhere", () => {
    expect(() => reach([reachableSpace({ permissions: ["chat:read"] })])).toThrow(
      "You can act in no space of this organization.",
    );
  });
});
