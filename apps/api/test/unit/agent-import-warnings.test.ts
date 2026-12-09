// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { AGENT_UI_META_KEY } from "@appstrate/core/validation";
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

  it("warns once per `dev.appstrate/` _meta key this version does not read", () => {
    expect(
      collectAgentImportWarnings({
        type: "agent",
        _meta: { "dev.appstrate/resources": { memory_mb: 4096 }, "dev.appstrate/other": 1 },
      }),
    ).toEqual([
      "_meta: 'dev.appstrate/resources' is not read by this version of Appstrate and has no effect.",
      "_meta: 'dev.appstrate/other' is not read by this version of Appstrate and has no effect.",
    ]);
  });

  it("stays silent on a key that is read and on another vendor's key", () => {
    expect(
      collectAgentImportWarnings({
        type: "agent",
        _meta: { [AGENT_UI_META_KEY]: { color: "emerald" }, "com.example/anything": {} },
      }),
    ).toEqual([]);
  });
});
