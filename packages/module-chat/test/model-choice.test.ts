// SPDX-License-Identifier: Apache-2.0

/** Which model a conversation is on, the settings that go with it, and the files it is sent. */

import { describe, expect, it } from "bun:test";
import type { ModelGenerationCapabilities } from "@appstrate/core/model-generation";
import {
  NO_MODEL_CHOICE,
  pickChange,
  selectedModelOf,
  type ModelChoice,
} from "../src/ui/model-choice.ts";

const REASONS: ModelGenerationCapabilities = {
  temperature: "supported",
  reasoning: { supported: "supported", adaptive: false, levels: { high: "supported" } },
};
const PLAIN: ModelGenerationCapabilities = {
  temperature: "supported",
  reasoning: { supported: "unsupported", adaptive: false, levels: {} },
};

const MODELS = [
  { id: "first", generation: PLAIN },
  { id: "org", is_default: true, generation: REASONS },
  { id: "mine", generation: PLAIN },
  { id: "assistant", generation: REASONS },
  { id: "dead", needs_reconnection: true },
  { id: "off", enabled: false },
];

const on = (
  model_id: string | null,
  generation: ModelChoice["generation"] = null,
): ModelChoice => ({
  model_id,
  generation,
});

describe("the model a conversation is on", () => {
  it("is its own, else the assistant's, else the organization's default", () => {
    expect(selectedModelOf(MODELS, on("mine"), on("assistant")).id).toBe("mine");
    expect(selectedModelOf(MODELS, NO_MODEL_CHOICE, on("assistant")).id).toBe("assistant");
    expect(selectedModelOf(MODELS, NO_MODEL_CHOICE, NO_MODEL_CHOICE).id).toBe("org");
  });

  it("passes over a model that can no longer be used, at each level", () => {
    expect(selectedModelOf(MODELS, on("dead"), on("assistant")).id).toBe("assistant");
    expect(selectedModelOf(MODELS, on("gone"), on("off")).id).toBe("org");
  });

  it("falls back on the first usable model of an organization without a default", () => {
    const noDefault = MODELS.filter((model) => model.id !== "org");
    expect(selectedModelOf(noDefault, NO_MODEL_CHOICE, NO_MODEL_CHOICE).id).toBe("first");
    expect(selectedModelOf([], NO_MODEL_CHOICE, NO_MODEL_CHOICE).id).toBeNull();
  });

  it("keeps the choice as it is until the catalog is read", () => {
    expect(selectedModelOf(undefined, on("mine"), on("assistant")).id).toBe("mine");
    expect(selectedModelOf(undefined, NO_MODEL_CHOICE, NO_MODEL_CHOICE).id).toBeNull();
  });
});

describe("the settings in force", () => {
  it("are the conversation's, else the assistant's, without what the model refuses", () => {
    const high = { reasoning_level: "high" as const };
    expect(selectedModelOf(MODELS, on(null, high), NO_MODEL_CHOICE).generation).toEqual(high);
    expect(selectedModelOf(MODELS, NO_MODEL_CHOICE, on(null, high)).generation).toEqual(high);
    expect(selectedModelOf(MODELS, on(null, {}), on(null, high)).generation).toEqual({});
    expect(selectedModelOf(MODELS, on("mine"), on(null, high)).generation).toEqual({});
  });

  it("are never those chosen for another model", () => {
    const high = { reasoning_level: "high" as const };
    const generation = (...choices: Parameters<typeof selectedModelOf>[1][]) =>
      selectedModelOf(MODELS, choices[0]!, choices[1]!).generation;
    expect(generation(on("org"), on("assistant", high))).toEqual({});
    expect(generation(on("dead", high), on("assistant"))).toEqual({});
    expect(generation(on("dead"), on("assistant", high))).toEqual(high);
    expect(generation(on(null), on("dead", high))).toEqual({});
  });

  it("follow a pick, without what the picked model refuses", () => {
    const own = on("org", { reasoning_level: "high", temperature: 0.2 });
    expect(pickChange(MODELS, own, "mine")).toEqual({
      model_id: "mine",
      generation: { temperature: 0.2 },
    });
    expect(pickChange(MODELS, own, "assistant")).toEqual({
      model_id: "assistant",
      generation: { reasoning_level: "high", temperature: 0.2 },
    });
    // None of its own: nothing to say of them.
    expect(pickChange(MODELS, NO_MODEL_CHOICE, "mine")).toEqual({ model_id: "mine" });
  });
});

describe("the files the model is sent", () => {
  const sends = (model: { input?: string[]; apiShape?: string | null }) =>
    selectedModelOf([{ id: "m", ...model }], on("m"), NO_MODEL_CHOICE).sends;

  it("are refused only when the catalog declares it impossible", () => {
    expect(sends({})).toEqual({ image: true, pdf: true });
    expect(sends({ input: ["text"] })).toEqual({ image: false, pdf: false });
    expect(sends({ input: ["text", "image"], apiShape: "anthropic-messages" })).toEqual({
      image: true,
      pdf: true,
    });
    expect(sends({ input: ["text", "image"], apiShape: "mistral-conversations" }).pdf).toBe(false);
  });
});
