// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { conversationTurnCan } from "../src/ui/conversation-scope.ts";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { toolResponsePart } from "./thread-fixture.tsx";

describe("callSpaceOf", () => {
  const space = (
    response: unknown,
    extra: Parameters<typeof toolResponsePart>[2],
  ): string | undefined => callSpaceOf({ response: toolResponsePart("c1", response, extra) });

  it("reads the space the call's response says it acted in, the resolved target last", () => {
    expect(space({}, { acted_space_ids: ["spc_a"] })).toBe("spc_a");
    expect(space({}, { acted_space_ids: ["spc_caller", "spc_target"] })).toBe("spc_target");
    expect(
      space("forbidden", { is_error: true, acted_space_ids: ["spc_caller", "spc_target"] }),
    ).toBe("spc_target");
  });

  it("is undefined while the call runs, for an organization-only receipt, or none", () => {
    expect(callSpaceOf({})).toBeUndefined();
    expect(space({}, { acted_space_ids: [] })).toBeUndefined();
    expect(space({}, {})).toBeUndefined();
  });
});

describe("the composer of a limited conversation", () => {
  it("offers only actions its origin can perform, and goes read-only when that origin is no longer in the acting set", () => {
    const host = {
      actingSpaceIds: ["origin", "other"],
      can: () => true,
      canIn: (space: string, permission: string) =>
        space === "origin" && permission === "chat:write",
    };
    const scope = { originSpaceId: "origin", restricted: true };
    expect(conversationTurnCan(scope, host)("chat:write")).toBe(true);
    expect(conversationTurnCan(scope, host)("skills:read")).toBe(false);
    expect(conversationTurnCan(scope, { ...host, actingSpaceIds: ["other"] })("chat:write")).toBe(
      false,
    );
    expect(conversationTurnCan({ ...scope, restricted: false }, host)("skills:read")).toBe(true);
  });
});
