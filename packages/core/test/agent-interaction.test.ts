// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { AGENT_INTERACTION_META_KEY, readAgentInteractionMode } from "../src/validation.ts";

describe("readAgentInteractionMode", () => {
  it("reads the Conversation mark", () => {
    expect(
      readAgentInteractionMode({
        _meta: { "dev.appstrate/interaction": { mode: "conversation" } },
      }),
    ).toBe("conversation");
  });

  it("reads an absent mark as null", () => {
    for (const manifest of [{}, { _meta: {} }, { _meta: { "dev.appstrate/ui": {} } }]) {
      expect(readAgentInteractionMode(manifest)).toBeNull();
    }
  });

  it("reads an unknown value as null", () => {
    for (const mode of ["form", "Conversation", ""]) {
      expect(
        readAgentInteractionMode({ _meta: { [AGENT_INTERACTION_META_KEY]: { mode } } }),
      ).toBeNull();
    }
  });

  it("reads a value of the wrong type as null, at any depth", () => {
    for (const mode of [true, 1, null, ["conversation"], { conversation: true }]) {
      expect(
        readAgentInteractionMode({ _meta: { [AGENT_INTERACTION_META_KEY]: { mode } } }),
      ).toBeNull();
    }
    for (const mark of ["conversation", null, ["conversation"]]) {
      expect(
        readAgentInteractionMode({ _meta: { [AGENT_INTERACTION_META_KEY]: mark } }),
      ).toBeNull();
    }
    for (const _meta of ["conversation", null, []]) {
      expect(readAgentInteractionMode({ _meta })).toBeNull();
    }
  });
});
