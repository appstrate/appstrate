// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import { buildMetric } from "../../src/runner/event-builders.ts";

const BASE = { runId: "run_builders", timestamp: 1_700_000_000_000 };
const USAGE = { input_tokens: 120, output_tokens: 30 };

describe("buildMetric", () => {
  it("carries the running usage and the cost", () => {
    expect(buildMetric(BASE, USAGE, 0.25)).toEqual({
      type: "appstrate.metric",
      timestamp: BASE.timestamp,
      runId: BASE.runId,
      usage: USAGE,
      cost: 0.25,
    });
  });

  it("omits the cost of an unpriced model, and keeps a zero cost", () => {
    expect("cost" in buildMetric(BASE, USAGE)).toBe(false);
    expect(buildMetric(BASE, USAGE, 0)).toMatchObject({ cost: 0 });
  });
});
