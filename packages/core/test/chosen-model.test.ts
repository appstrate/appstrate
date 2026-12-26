// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/** What a chat message takes of the conversation's choice and of the assistant's. */

import { describe, expect, it } from "bun:test";
import { chosenModel } from "../src/model-generation.ts";

const LOW = { reasoning_level: "low" as const };
const HIGH = { reasoning_level: "high" as const };
/** `gone` serves no more. */
const serves = (id: string) => id !== "gone";

describe("chosenModel", () => {
  // The conversation's model and settings, the assistant's, then what the message takes.
  it.each([
    [null, null, null, null, null, null],
    [null, null, null, HIGH, null, HIGH],
    [null, null, "a", HIGH, "a", HIGH],
    [null, null, "gone", HIGH, null, null],
    [null, LOW, null, HIGH, null, LOW],
    [null, LOW, "a", HIGH, "a", LOW],
    [null, LOW, "gone", HIGH, null, LOW],
    ["c", null, null, HIGH, "c", null],
    ["c", null, "a", HIGH, "c", null],
    ["c", LOW, "a", HIGH, "c", LOW],
    ["c", LOW, "gone", HIGH, "c", LOW],
    ["gone", LOW, null, HIGH, null, HIGH],
    ["gone", LOW, null, null, null, null],
    ["gone", LOW, "a", HIGH, "a", HIGH],
    ["gone", LOW, "a", null, "a", null],
    ["gone", LOW, "gone", HIGH, null, null],
  ])("%p with %p, over %p with %p: %p with %p", (model, own, theirs, inherited, modelId, takes) => {
    expect(
      chosenModel(
        { modelId: model, generation: own },
        { modelId: theirs, generation: inherited },
        serves,
      ),
    ).toEqual({ modelId, generation: takes });
  });
});
