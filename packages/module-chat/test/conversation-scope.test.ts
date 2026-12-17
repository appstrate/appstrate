// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { conversationTurnCan, outcomeSpaceOf } from "../src/ui/conversation-scope.ts";
import { responseOutcome } from "@appstrate/ui/transcript/tool-presentation";
import { toolResponsePart } from "./thread-fixture.tsx";

describe("outcomeSpaceOf", () => {
  const outcome = (extra: Parameters<typeof toolResponsePart>[2]) =>
    responseOutcome(toolResponsePart("c1", {}, extra));

  it("reads the space the call's response says it acted in", () => {
    expect(outcomeSpaceOf(outcome({ acted_space_ids: ["spc_a"] }))).toBe("spc_a");
  });

  it("prefers the resolved target, a failure's included", () => {
    expect(outcomeSpaceOf(outcome({ acted_space_ids: ["spc_caller", "spc_target"] }))).toBe(
      "spc_target",
    );
    expect(
      outcomeSpaceOf(
        responseOutcome(
          toolResponsePart("c1", "forbidden", {
            is_error: true,
            acted_space_ids: ["spc_caller", "spc_target"],
          }),
        ),
      ),
    ).toBe("spc_target");
  });

  it("honors an organization-only receipt", () => {
    expect(outcomeSpaceOf({ actedSpaceIds: [] })).toBeUndefined();
  });

  it("is undefined while the call runs, or for a response that names no space", () => {
    expect(outcomeSpaceOf(undefined)).toBeUndefined();
    expect(outcomeSpaceOf(outcome({}))).toBeUndefined();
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
