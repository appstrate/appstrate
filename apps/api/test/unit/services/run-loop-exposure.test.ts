// SPDX-License-Identifier: Apache-2.0

/**
 * `exposeSpecTools`: a selected tool the listing rejected for its definition is unavailable as
 * `invalid_definition`, never as unlisted, and an unrestricted selection names no loss.
 * `exposeReportedTools`: a run's own selection among the tools a sandbox reports.
 */

import { describe, it, expect } from "bun:test";
import type { IntegrationSpawnSpec, SidecarIntegrationReport } from "@appstrate/core/sidecar-types";
import { exposeTool, type Tool } from "@appstrate/mcp-transport";
import {
  exposeReportedTools,
  exposeSpecTools,
  noToolExposedError,
  upstreamTool,
  type SpecExposure,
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

  it("names what an unrestricted selection lost once no tool of the integration is left", () => {
    const every = { toolAllowlist: undefined, hiddenTools: ["hidden"], blockedTools: ["search"] };
    const opts = { from: "server" as const, unserved: invalid("broken", "hidden") };
    expect(exposeSpecTools(spec(every), listed, opts)).toMatchObject({
      definitions: [],
      unavailable: [
        { name: "search", reason: "blocked_in_space" },
        { name: "broken", reason: "invalid_definition" },
      ],
    });
    const apiCalls = [{ authKey: "key", toolName: "api_call", authorizedUris: [] }];
    expect(exposeSpecTools(spec({ ...every, apiCalls }), listed, opts).unavailable).toEqual([]);
  });
});

describe("exposeReportedTools: a sandbox serves every tool of a runner, each run exposes its own", () => {
  /** `tool` as a sidecar reports it: under the name and stamp `exposeTool` gives. */
  const reported = (
    tool: string,
    namespace = "docs",
    integrationId = spec().integrationId,
    description = tool,
  ) => {
    const upstream: Tool = { name: tool, description, inputSchema: { type: "object" } };
    const exposed = exposeTool(upstream, { integrationId, namespace, isTaken: () => false });
    if (!("descriptor" in exposed)) throw new Error(`${tool} is not exposable`);
    return {
      descriptor: { ...exposed.descriptor },
      listed_name: tool,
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

  const OTHER = "0".repeat(64);
  const HIDDEN_CHAR = "del\u200bete";
  const pin = (name: string, ...fingerprints: string[]) =>
    // `JSON.parse` keeps `__proto__` an own key, as the wire does.
    JSON.parse(JSON.stringify([[name, fingerprints]])).reduce(
      (pins: Record<string, string[]>, [key, value]: [string, string[]]) =>
        Object.defineProperty(pins, key, { value, enumerable: true }),
      {},
    ) as Record<string, string[]>;
  const cases: Array<{
    name: string;
    spec: Partial<IntegrationSpawnSpec>;
    tools: ReturnType<typeof reported>[];
    unserved?: SidecarIntegrationReport["unavailable_tools"];
    exposed: string[];
    unavailable: SpecExposure["unavailable"];
  }> = [
    {
      name: "a tool pinned to no approved definition is withheld",
      spec: { toolAllowlist: ["search"], approvedToolFingerprints: { search: [] } },
      tools: [reported("search")],
      exposed: [],
      unavailable: [{ name: "search", reason: "definition_not_approved" }],
    },
    {
      name: "a pinned tool is gated without a selection too, and served under an approved one",
      spec: {
        approvedToolFingerprints: {
          search: [OTHER],
          read: [OTHER, reported("read").fingerprint],
        },
      },
      tools: [reported("search"), reported("read")],
      exposed: ["docs__read"],
      unavailable: [{ name: "search", reason: "definition_not_approved" }],
    },
    {
      name: "a tool absent from the pins is not gated, one named as an Object member included",
      spec: { approvedToolFingerprints: { other: [] } },
      tools: ["search", "constructor", "toString"].map((name) => reported(name)),
      exposed: ["docs__search", "docs__constructor", "docs__toString"],
      unavailable: [],
    },
    {
      name: "a pin on an Object member's name gates it",
      spec: { approvedToolFingerprints: pin("constructor") },
      tools: [reported("constructor")],
      exposed: [],
      unavailable: [{ name: "constructor", reason: "definition_not_approved" }],
    },
    {
      name: "`__proto__` is never served once any tool is pinned",
      spec: { approvedToolFingerprints: { other: [] } },
      tools: [reported("__proto__"), reported("search")],
      exposed: ["docs__search"],
      unavailable: [{ name: "__proto__", reason: "definition_not_approved" }],
    },
    {
      name: "hidden wins over blocked, and an unselected tool of either is not named",
      spec: {
        toolAllowlist: ["search", "both", "blocked"],
        hiddenTools: ["both", "hidden_unselected"],
        blockedTools: ["both", "blocked", "blocked_unselected"],
      },
      tools: ["search", "both", "blocked", "hidden_unselected", "blocked_unselected"].map((name) =>
        reported(name),
      ),
      exposed: ["docs__search"],
      unavailable: [
        { name: "both", reason: "hidden_tools" },
        { name: "blocked", reason: "blocked_in_space" },
      ],
    },
    {
      name: "a tool the sidecar refused for its name is a loss of a selection, not of every tool",
      spec: {},
      tools: [reported("search")],
      unserved: [{ name: "se arch", reason: "name_collision" }],
      exposed: ["docs__search"],
      unavailable: [],
    },
    {
      name: "a name listed twice is judged on its first definition",
      spec: {
        approvedToolFingerprints: {
          search: [reported("search", "docs", undefined, "approved").fingerprint],
        },
      },
      tools: [
        reported("search", "docs", undefined, "changed"),
        reported("search", "docs", undefined, "approved"),
      ],
      exposed: [],
      unavailable: [{ name: "search", reason: "definition_not_approved" }],
    },
    {
      name: "a block recorded under a listed name with a hidden character holds",
      spec: { toolAllowlist: [HIDDEN_CHAR], blockedTools: [HIDDEN_CHAR] },
      tools: [reported(HIDDEN_CHAR)],
      exposed: [],
      unavailable: [{ name: HIDDEN_CHAR, reason: "blocked_in_space" }],
    },
    {
      name: "a hidden tool and a pin recorded under such a name hold, and a selection finds it",
      spec: {
        toolAllowlist: [HIDDEN_CHAR, "re\u200bad", "h\u200bidden"],
        hiddenTools: ["h\u200bidden"],
        approvedToolFingerprints: { [HIDDEN_CHAR]: [OTHER] },
      },
      tools: [HIDDEN_CHAR, "re\u200bad", "h\u200bidden"].map((name) => reported(name)),
      exposed: ["docs__re_ad"],
      unavailable: [
        { name: HIDDEN_CHAR, reason: "definition_not_approved" },
        { name: "h\u200bidden", reason: "hidden_tools" },
      ],
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const run = spec({ toolAllowlist: undefined, hiddenTools: undefined, ...c.spec });
      const { definitions, unavailable } = exposeReportedTools(run, "docs", {
        tools: c.tools,
        ...(c.unserved ? { unavailable_tools: c.unserved } : {}),
      });
      expect(definitions.map((d) => d.descriptor.name)).toEqual(c.exposed);
      expect(unavailable).toEqual(c.unavailable);
      // A remote server's listing is judged by the same names.
      if (c.unserved) return;
      const remote = exposeSpecTools(
        run,
        c.tools.map(({ descriptor, listed_name, fingerprint }) => ({
          tool: { ...(descriptor as unknown as Tool), name: listed_name },
          fingerprint,
        })),
        { from: "server" },
      );
      expect(remote.definitions.map((d) => d.descriptor.name)).toEqual(c.exposed);
      expect(remote.unavailable).toEqual(c.unavailable);
    });
  }

  it("says where to look when nothing is callable", () => {
    expect(noToolExposedError(spec()).message).toContain("must list at least one tool");
    expect(noToolExposedError(spec({ toolAllowlist: undefined })).message).toContain(
      "advertised no tool",
    );
  });
});
