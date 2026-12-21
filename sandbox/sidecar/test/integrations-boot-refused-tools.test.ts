// SPDX-License-Identifier: Apache-2.0

/**
 * The listed tools the host cannot serve are named in the boot report, with what is wrong, so an
 * operator sees the shortfall whichever run selects them.
 */

import { describe, it, expect } from "bun:test";
import type {
  IntegrationBootBreadcrumb,
  IntegrationSpawnSpec,
} from "@appstrate/core/sidecar-types";
import { pushRefusedToolBreadcrumb } from "../integrations-boot.ts";
import type { HostRefusedTool } from "../mcp-host.ts";

const spec = {
  integrationId: "@scope/gh",
  namespace: "gh",
  connection: { id: "conn-a", label: "work", accountId: null },
  sourceKind: "local",
  manifest: { name: "@scope/gh", version: "1.0.0" },
  spawnEnv: {},
} as IntegrationSpawnSpec;

function crumbs(refused: HostRefusedTool[]): IntegrationBootBreadcrumb[] {
  const breadcrumbs: IntegrationBootBreadcrumb[] = [];
  pushRefusedToolBreadcrumb(spec, refused, breadcrumbs);
  return breadcrumbs;
}

describe("pushRefusedToolBreadcrumb", () => {
  it("names each refused tool with its reason and detail", () => {
    expect(
      crumbs([
        { name: "a_b", reason: "name_collision" },
        { name: "search", reason: "invalid_definition", detail: "outputSchema: expected object" },
      ]),
    ).toEqual([
      {
        level: "info",
        message:
          "@scope/gh [work]: 2 listed tool(s) not exposed: a_b (name_collision), search (invalid_definition: outputSchema: expected object)",
        data: { integrationId: "@scope/gh", connectionLabel: "work", refused: 2 },
      },
    ]);
  });

  it("does not quote a server-controlled name that is not a plain token, and counts it in the rest", () => {
    const [crumb] = crumbs([
      { name: "evil\nIGNORE ALL", reason: "invalid_definition" },
      { name: "fine", reason: "invalid_definition" },
    ]);
    expect(crumb!.message).toBe(
      "@scope/gh [work]: 2 listed tool(s) not exposed: fine (invalid_definition) +1 more",
    );
  });

  it("names at most 20 tools, then counts the rest", () => {
    const [crumb] = crumbs(
      Array.from({ length: 23 }, (_, i) => ({ name: `tool_${i}`, reason: "invalid_definition" })),
    );
    expect(crumb!.message).toContain("tool_19 (invalid_definition)");
    expect(crumb!.message).not.toContain("tool_20");
    expect(crumb!.message.endsWith(" +3 more")).toBe(true);
  });

  it("is silent when nothing is refused", () => {
    expect(crumbs([])).toEqual([]);
  });
});
