// SPDX-License-Identifier: Apache-2.0

/**
 * The rules of a run tree that need no database (`services/run-tree.ts`): the scope an inline
 * child may hold against its parent's (each row of `childScopeRefusal`'s table), the child's
 * deadline, and what a spawn spec gives a run.
 */

import { describe, expect, it } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import {
  childScopeRefusal,
  clampChildTimeout,
  specTools,
  type RunTreeScope,
} from "../../src/services/run-tree.ts";

const GMAIL = "@acme/gmail";
const SLACK = "@acme/slack";

function connection(connectionId: string): ResolvedConnectionMap[string][number] {
  return {
    connectionId,
    source: "member_pin",
    label: connectionId,
    accountId: `acct-${connectionId}`,
  };
}

function scope(overrides: Partial<RunTreeScope> = {}): RunTreeScope {
  return {
    integrationVersions: { [GMAIL]: { version: "1.2.0", source: "version" } },
    tools: new Map([[GMAIL, new Set(["search", "send"])]]),
    skills: new Set(["@acme/summarize@1.0.0"]),
    connections: { [GMAIL]: [connection("conn_a")] },
    ...overrides,
  };
}

function codeOf(parent: RunTreeScope, child: RunTreeScope): string | null {
  return childScopeRefusal(parent, child)?.code ?? null;
}

describe("childScopeRefusal", () => {
  it("passes a child holding exactly what its parent holds, or less", () => {
    expect(codeOf(scope(), scope())).toBeNull();
    expect(
      codeOf(
        scope(),
        scope({
          tools: new Map([[GMAIL, new Set(["search"])]]),
          skills: new Set(),
          connections: {},
        }),
      ),
    ).toBeNull();
  });

  it("refuses an integration the parent does not declare", () => {
    const child = scope({
      integrationVersions: {
        [GMAIL]: { version: "1.2.0", source: "version" },
        [SLACK]: { version: "1.0.0", source: "version" },
      },
    });
    expect(codeOf(scope(), child)).toBe("run_tree_integration_not_held");
  });

  it("refuses an integration resolved at another version or source", () => {
    expect(
      codeOf(
        scope(),
        scope({ integrationVersions: { [GMAIL]: { version: "1.3.0", source: "version" } } }),
      ),
    ).toBe("run_tree_version_mismatch");
    expect(
      codeOf(
        scope(),
        scope({ integrationVersions: { [GMAIL]: { version: null, source: "draft" } } }),
      ),
    ).toBe("run_tree_version_mismatch");
  });

  it("refuses tools of an integration the parent starts without", () => {
    const parent = scope({ tools: new Map() });
    expect(codeOf(parent, scope())).toBe("run_tree_tool_not_held");
  });

  it("refuses every tool of an integration when the parent holds a list", () => {
    expect(codeOf(scope(), scope({ tools: new Map([[GMAIL, "*"]]) }))).toBe(
      "run_tree_tool_not_held",
    );
  });

  it("refuses a tool the parent does not hold", () => {
    const child = scope({ tools: new Map([[GMAIL, new Set(["search", "delete"])]]) });
    const refusal = childScopeRefusal(scope(), child);
    expect(refusal?.code).toBe("run_tree_tool_not_held");
    expect(refusal?.message).toContain("'delete'");
  });

  it("passes any tool list under a parent holding every tool", () => {
    const parent = scope({ tools: new Map([[GMAIL, "*"]]) });
    expect(codeOf(parent, scope({ tools: new Map([[GMAIL, "*"]]) }))).toBeNull();
    expect(codeOf(parent, scope())).toBeNull();
  });

  it("refuses a connection the parent is not bound to", () => {
    const child = scope({ connections: { [GMAIL]: [connection("conn_b")] } });
    expect(codeOf(scope(), child)).toBe("run_tree_connection_not_held");
    expect(codeOf(scope({ connections: null }), scope())).toBe("run_tree_connection_not_held");
  });

  it("refuses a skill at another version, and a skill the parent does not have", () => {
    expect(codeOf(scope(), scope({ skills: new Set(["@acme/summarize@2.0.0"]) }))).toBe(
      "run_tree_version_mismatch",
    );
    expect(codeOf(scope(), scope({ skills: new Set(["@acme/translate@1.0.0"]) }))).toBe(
      "run_tree_skill_not_held",
    );
  });
});

describe("clampChildTimeout", () => {
  const now = 1_000_000;

  it("keeps the child's own timeout when the parent has more time left", () => {
    expect(clampChildTimeout(60, now + 600_000, now)).toBe(60);
  });

  it("clamps the child's timeout to what remains of its parent's", () => {
    expect(clampChildTimeout(600, now + 90_500, now)).toBe(90);
  });

  it("refuses a child when its parent has less than a second left", () => {
    expect(() => clampChildTimeout(600, now + 900, now)).toThrow(
      expect.objectContaining({ code: "run_tree_deadline_passed" }),
    );
  });
});

describe("specTools", () => {
  const spec = (overrides: Partial<IntegrationSpawnSpec>): IntegrationSpawnSpec =>
    ({ integrationId: GMAIL, ...overrides }) as IntegrationSpawnSpec;

  it("holds the allowlist less what the space blocks or the manifest hides", () => {
    const tools = specTools([
      spec({ toolAllowlist: ["search", "send", "delete"], blockedTools: ["delete"] }),
    ]);
    expect(tools.get(GMAIL)).toEqual(new Set(["search", "send"]));
  });

  it("holds every tool without an allowlist, whatever another spec of it lists", () => {
    const tools = specTools([spec({ toolAllowlist: ["search"] }), spec({})]);
    expect(tools.get(GMAIL)).toBe("*");
  });
});
