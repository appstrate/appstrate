// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { findModelFallback } from "../run-model-fallback";

const warning = (data: Record<string, unknown>, id = "2"): PublicTranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "step",
  type: "warning",
  level: "warn",
  data,
});

// As `modelFallbackSteps` (apps/api run-context-builder.ts) writes it.
const fallback = warning({
  message: "the model set for this run ('mdl_pin') is no longer usable",
  code: "model_fallback",
  pinned_model_id: "mdl_pin",
  model: "Mistral Medium",
  reason: "pinned_model_unavailable",
});

const log: PublicTranscriptEntry = {
  id: "1",
  turn_id: "trn_1",
  kind: "step",
  type: "log",
  level: "info",
  data: { message: "x" },
};

describe("findModelFallback", () => {
  it("reads the chosen id and the model that served off the run's warning step", () => {
    expect(findModelFallback([log, fallback])).toEqual({
      pinnedModelId: "mdl_pin",
      model: "Mistral Medium",
    });
  });

  it("is null without the warning, without entries, or with a malformed one", () => {
    expect(findModelFallback([log])).toBeNull();
    expect(findModelFallback(undefined)).toBeNull();
    expect(findModelFallback([warning({ code: "model_fallback", model: "X" })])).toBeNull();
    expect(
      findModelFallback([warning({ code: "other", pinned_model_id: "a", model: "b" })]),
    ).toBeNull();
    // Another step type carrying the code is not the marker.
    expect(
      findModelFallback([
        {
          id: "3",
          turn_id: "trn_1",
          kind: "step",
          type: "log",
          level: "info",
          data: { code: "model_fallback", pinned_model_id: "a", model: "b" },
        },
      ]),
    ).toBeNull();
  });
});
