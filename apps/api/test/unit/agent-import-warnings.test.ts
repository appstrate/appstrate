// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { AGENT_INTERACTION_META_KEY, AGENT_UI_META_KEY } from "@appstrate/core/validation";
import { collectAgentImportWarnings as collectAll } from "../../src/services/agent-import-warnings.ts";
import { _setRunLimitsForTesting } from "../../src/services/run-limits.ts";

/** An agent that selects the platform's `log` tool, so only the warning under test is raised. */
const LOGS = {
  dependencies: { integrations: { "@appstrate/platform": "^1.0.0" } },
  integrations_configuration: { "@appstrate/platform": { tools: ["log"] } },
};
const collectAgentImportWarnings = (manifest: Record<string, unknown> | null) =>
  collectAll(manifest && manifest.type === "agent" ? { ...LOGS, ...manifest } : manifest);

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
        _meta: {
          [AGENT_UI_META_KEY]: { color: "emerald" },
          [AGENT_INTERACTION_META_KEY]: { message: { required: true }, message_field: "request" },
          "com.example/anything": {},
        },
      }),
    ).toEqual([]);
  });

  describe("an agent that cannot report progress", () => {
    const NO_LOG =
      "integrations_configuration: the agent does not select the `log` tool of @appstrate/platform, " +
      "so it cannot write its own progress entries; the journal of its runs shows only its messages and " +
      "tool calls. Declare the integration and select `log` to let the user follow a run.";
    const platform = (config?: Record<string, unknown>) => ({
      type: "agent",
      dependencies: { integrations: { "@appstrate/platform": "^1.0.0" } },
      ...(config ? { integrations_configuration: { "@appstrate/platform": config } } : {}),
    });

    it.each([
      ["declares no integration", { type: "agent" }],
      [
        "declares only another integration",
        {
          type: "agent",
          dependencies: { integrations: { "@acme/gmail": "^1.0.0" } },
        },
      ],
      ["selects other platform tools", platform({ tools: ["note", "pin"] })],
      ["selects no platform tool", platform({ tools: [] })],
    ])("warns when it %s", (_label, manifest) => {
      expect(collectAll(manifest)).toEqual([NO_LOG]);
    });

    it.each([
      ["inherits the platform's default tools", platform()],
      ["selects `log`", platform({ tools: ["note", "log"] })],
      ["selects every platform tool", platform({ tools: "*" })],
    ])("stays silent when it %s", (_label, manifest) => {
      expect(collectAll(manifest)).toEqual([]);
    });
  });
});

describe("the platform integration's default tools", () => {
  // `selectsPlatformLog` treats an entry with no `tools` selection as selecting `log`: that holds
  // only while the packaged platform integration lists `log` in its `default_tools`.
  it("list `log`", async () => {
    const manifestPath = join(
      import.meta.dir,
      "../../../../scripts/system-packages/integration-platform-1.6.0/manifest.json",
    );
    const manifest = (await Bun.file(manifestPath).json()) as { default_tools: string[] };
    expect(manifest.default_tools).toContain("log");
  });
});
