// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { collectAgentImportWarnings } from "../../src/services/agent-import-warnings.ts";
import { _setRunLimitsForTesting } from "../../src/services/run-limits.ts";

describe("collectAgentImportWarnings", () => {
  afterEach(() => {
    _setRunLimitsForTesting({}, {});
  });

  it("warns when the declared timeout exceeds the deployment ceiling", () => {
    _setRunLimitsForTesting({ timeout_ceiling_seconds: 900 }, {});
    expect(collectAgentImportWarnings({ type: "agent", timeout: 10800 })).toEqual([
      "timeout: declared 10800s exceeds this deployment's ceiling — runs will be capped at 900s.",
    ]);
  });

  it("stays silent at or below the ceiling", () => {
    _setRunLimitsForTesting({ timeout_ceiling_seconds: 900 }, {});
    expect(collectAgentImportWarnings({ type: "agent", timeout: 900 })).toEqual([]);
    expect(collectAgentImportWarnings({ type: "agent" })).toEqual([]);
  });

  it("stays silent for non-agents", () => {
    _setRunLimitsForTesting({ timeout_ceiling_seconds: 900 }, {});
    expect(collectAgentImportWarnings({ type: "skill", timeout: 10800 })).toEqual([]);
    expect(collectAgentImportWarnings(null)).toEqual([]);
  });
});
