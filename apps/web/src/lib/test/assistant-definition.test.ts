// SPDX-License-Identifier: Apache-2.0

/** What My assistant sends of its instructions and model: what the reader changed, nothing else. */

import { describe, expect, it } from "bun:test";
import { definitionUpdate } from "../assistant-definition.ts";

const stored = { model_id: "m_1", generation: { temperature: 0.2 } };
const HIGH = { reasoning_level: "high" as const };
const left = <T>(value: T) => ({ value, dirty: false });
const changed = <T>(value: T) => ({ value, dirty: true });

describe("definitionUpdate", () => {
  it("sends the instructions alone", () => {
    expect(definitionUpdate(stored, changed("Bref."), left(stored))).toEqual({
      instructions: "Bref.",
    });
  });

  it("sends the settings alone", () => {
    const choice = changed({ model_id: "m_1", generation: HIGH });
    expect(definitionUpdate(stored, left("Bref."), choice)).toEqual({ generation: HIGH });
  });

  it("sends the settings with the model they are for, unchanged or not", () => {
    const choice = changed({ model_id: null, generation: stored.generation });
    expect(definitionUpdate(stored, left("Bref."), choice)).toEqual(choice.value);
  });
});
