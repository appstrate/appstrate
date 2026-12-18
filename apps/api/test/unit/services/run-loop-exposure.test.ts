// SPDX-License-Identifier: Apache-2.0

/**
 * `exposeSpecTools`: a selected tool the listing rejected for its definition is unavailable as
 * `invalid_definition`, never as unlisted, and an unrestricted selection names no loss.
 */

import { describe, it, expect } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import {
  exposeSpecTools,
  upstreamTool,
} from "../../../src/services/run-loop/tool-sources/exposure.ts";

const spec = (overrides: Partial<IntegrationSpawnSpec> = {}): IntegrationSpawnSpec => ({
  integrationId: "@test/docs",
  namespace: "docs",
  sourceKind: "remote",
  manifest: { name: "@test/docs", version: "1.0.0" },
  spawnEnv: {},
  toolAllowlist: ["search", "broken", "hidden", "missing"],
  hiddenTools: ["hidden"],
  ...overrides,
});

const listed = [upstreamTool({ name: "search", inputSchema: { type: "object" } })];

describe("exposeSpecTools — definitions the listing rejected", () => {
  it("reports a selected rejected tool as invalid_definition, an unlisted one as not_listed", () => {
    const exposure = exposeSpecTools(spec(), listed, {
      trusted: false,
      invalid: ["broken", "hidden", "unselected"],
    });
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs__search"]);
    expect(exposure.unavailable).toEqual([
      { name: "broken", reason: "invalid_definition" },
      { name: "hidden", reason: "hidden_tools" },
      { name: "missing", reason: "not_listed" },
    ]);
  });

  it("judges a name also listed with a usable definition once, by that definition", () => {
    const exposure = exposeSpecTools(spec(), listed, { trusted: false, invalid: ["search"] });
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs__search"]);
    expect(exposure.unavailable.map((u) => u.name)).not.toContain("search");
  });

  it("names no loss under an unrestricted selection", () => {
    const exposure = exposeSpecTools(spec({ toolAllowlist: undefined }), listed, {
      trusted: false,
      invalid: ["broken"],
    });
    expect(exposure.unavailable).toEqual([]);
  });
});
