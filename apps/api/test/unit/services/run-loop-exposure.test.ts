// SPDX-License-Identifier: Apache-2.0

/**
 * `exposeSpecTools`: a selected tool the listing rejected for its definition is unavailable as
 * `invalid_definition`, never as unlisted, and an unrestricted selection names no loss.
 * `exposeReportedTools`: a run's own selection among the tools a sandbox reports.
 */

import { describe, it, expect } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { withToolIntegration, type Tool } from "@appstrate/mcp-transport";
import {
  exposeReportedTools,
  exposeSpecTools,
  noToolExposedError,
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

const invalid = (...names: string[]) =>
  names.map((name) => ({ name, reason: "invalid_definition" as const }));

describe("exposeSpecTools — definitions the listing rejected", () => {
  it("reports a selected rejected tool as invalid_definition, an unlisted one as not_listed", () => {
    const exposure = exposeSpecTools(spec(), listed, {
      from: "server",
      unserved: invalid("broken", "hidden", "unselected"),
    });
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs__search"]);
    expect(exposure.unavailable).toEqual([
      { name: "broken", reason: "invalid_definition" },
      { name: "hidden", reason: "hidden_tools" },
      { name: "missing", reason: "not_listed" },
    ]);
  });

  it("judges a name also listed with a usable definition once, by that definition", () => {
    const exposure = exposeSpecTools(spec(), listed, {
      from: "server",
      unserved: invalid("search"),
    });
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs__search"]);
    expect(exposure.unavailable.map((u) => u.name)).not.toContain("search");
  });

  it("names no loss under an unrestricted selection", () => {
    const exposure = exposeSpecTools(spec({ toolAllowlist: undefined }), listed, {
      from: "server",
      unserved: invalid("broken"),
    });
    expect(exposure.unavailable).toEqual([]);
  });
});

describe("exposeReportedTools: a sandbox serves every tool of a runner, each run exposes its own", () => {
  const reported = (tool: string, namespace = "docs", integrationId = spec().integrationId) => {
    const upstream: Tool = { name: tool, inputSchema: { type: "object" } };
    return {
      descriptor: {
        ...withToolIntegration(
          { ...upstream, name: `${namespace}__${tool}` },
          integrationId,
          upstream,
        ),
      },
      fingerprint: upstreamTool(upstream).fingerprint,
    };
  };

  it("keeps this run's selection alone, renamed under its own namespace", () => {
    const exposure = exposeReportedTools(
      spec({ namespace: "docs_2", toolAllowlist: ["search", "missing"] }),
      "docs",
      { tools: [reported("search"), reported("delete")] },
    );
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs_2__search"]);
    expect([...exposure.servedNames]).toEqual([["docs_2__search", "docs__search"]]);
    expect(exposure.unavailable).toEqual([{ name: "missing", reason: "not_listed" }]);
    expect(exposure.refused).toEqual([]);
  });

  it("refuses a tool outside the runner's namespace, of another integration, or reported twice", () => {
    const exposure = exposeReportedTools(spec({ toolAllowlist: undefined }), "docs", {
      tools: [
        reported("search"),
        reported("search"),
        reported("send", "mail"),
        reported("send", "docs", "@acme/mail"),
      ],
    });
    expect(exposure.definitions.map((d) => d.descriptor.name)).toEqual(["docs__search"]);
    expect(exposure.refused).toEqual(["docs__search", "mail__send", "docs__send"]);
  });

  it("names a selected tool the sidecar could not report, with its reason", () => {
    const exposure = exposeReportedTools(spec({ toolAllowlist: ["big"] }), "docs", {
      tools: [],
      unavailable_tools: [
        { name: "big", reason: "listing_too_large" },
        { name: "other", reason: "listing_too_large" },
      ],
    });
    expect(exposure.unavailable).toEqual([{ name: "big", reason: "listing_too_large" }]);
  });

  it("says where to look when nothing is callable", () => {
    expect(noToolExposedError(spec()).message).toContain("must list at least one tool");
    expect(noToolExposedError(spec({ toolAllowlist: undefined })).message).toContain(
      "advertised no tool",
    );
  });
});
