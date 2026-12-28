// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  ACTIVE_IN_SPACES_HINT,
  ACTIVE_SPACES_META_KEY,
  SPACE_LIST_INLINE_MAX,
  describeSpace,
  describeSpaceList,
  disclosedSpaces,
  flattenName,
  projectActiveInSpaces,
  spaceActs,
  spaceIdRefusal,
} from "../src/mcp-spaces.ts";

describe("describeSpace", () => {
  it("names the space, its id and the caller's role there", () => {
    expect(describeSpace({ id: "spc_a", name: "Alpha", role: "admin" })).toBe(
      "Alpha (`spc_a`, role admin)",
    );
    expect(describeSpace({ id: "spc_a", name: "Alpha", role: "admin", personal: false })).toBe(
      "Alpha (`spc_a`, role admin)",
    );
  });

  it("marks the caller's own personal space", () => {
    expect(describeSpace({ id: "spc_p", name: "Perso", role: "admin", personal: true })).toBe(
      "Perso (`spc_p`, role admin, your personal space)",
    );
  });
});

describe("spaceActs", () => {
  const none = {
    invoke_operations: false,
    run_agents: false,
    inline_runs: false,
    call_integration_tools: false,
    create_packages: false,
  };

  it("names the acts granted, in one fixed order whatever the keys' order", () => {
    expect(spaceActs(none)).toEqual([]);
    expect(
      spaceActs({
        create_packages: true,
        run_agents: true,
        inline_runs: true,
        invoke_operations: true,
        call_integration_tools: false,
      }),
    ).toEqual(["invoke_operations", "run_agents", "inline_runs", "create_packages"]);
    expect(spaceActs({ ...none, call_integration_tools: true, invoke_operations: true })).toEqual([
      "invoke_operations",
      "call_integration_tools",
    ]);
  });
});

describe("spaceIdRefusal", () => {
  const spaces = [
    { id: "spc_a", name: "Alpha", role: "admin" },
    { id: "spc_b", name: "Beta", role: "viewer" },
  ];

  it("asks for the argument and lists the spaces when it is missing", () => {
    for (const missing of [undefined, null]) {
      expect(spaceIdRefusal(spaces, missing)).toEqual({
        code: "missing_argument",
        error:
          "space_id is required. Spaces you can act in: Alpha (`spc_a`, role admin); Beta (`spc_b`, role viewer).",
        arguments: ["space_id"],
        accepted: ["spc_a", "spc_b"],
      });
    }
  });

  it("refuses an id that is not a reachable space, whatever its type", () => {
    for (const unknown of ["spc_nope", 7]) {
      const refusal = spaceIdRefusal(spaces, unknown);
      expect(refusal?.code).toBe("unknown_space");
      expect(refusal?.error).toStartWith(
        `Unknown space_id: ${String(unknown)}. Spaces you can act in:`,
      );
      expect(refusal?.accepted).toEqual(["spc_a", "spc_b"]);
    }
  });

  it("accepts a reachable space", () => {
    expect(spaceIdRefusal(spaces, "spc_b")).toBeUndefined();
  });
});

describe("spaces above the inline cap", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `spc_${i}`, name: `S${i}`, role: "admin" }));

  it("describes each space up to the cap and only counts them above it", () => {
    expect(describeSpaceList(many(SPACE_LIST_INLINE_MAX))).toContain("`spc_0`");
    const text = describeSpaceList(many(SPACE_LIST_INLINE_MAX + 1));
    expect(text).toContain(`${SPACE_LIST_INLINE_MAX + 1} spaces`);
    expect(text).toContain("get_me");
    expect(text).not.toContain("`spc_0`");
  });

  it("keeps every id in `accepted` of a refusal while its text only counts", () => {
    const spaces = many(SPACE_LIST_INLINE_MAX + 2);
    const refusal = spaceIdRefusal(spaces, "spc_nope");
    expect(refusal?.accepted).toHaveLength(spaces.length);
    expect(refusal?.error).not.toContain("`spc_0`");
    expect(refusal?.error).toContain(`${spaces.length} spaces`);
  });
});

describe("projectActiveInSpaces", () => {
  const problem = (code: string) => ({
    code,
    detail: `Refused${ACTIVE_IN_SPACES_HINT}`,
    active_in_spaces: [
      { id: "spc_a", name: "Alpha" },
      { id: "spc_b", name: "Beta" },
    ],
  });

  it("trims and records the list of inline_run_not_allowed_in_space like the other codes", () => {
    const kept = projectActiveInSpaces(problem("inline_run_not_allowed_in_space"), () => [
      { id: "spc_b" },
    ]);
    expect(kept?.ids).toEqual(["spc_b"]);
    expect(kept?.body.active_in_spaces).toEqual([{ id: "spc_b", name: "Beta" }]);
  });

  it("drops the hint from the detail when no listed space is eligible", () => {
    const none = projectActiveInSpaces(problem("inline_run_not_allowed_in_space"), () => []);
    expect(none?.body.detail).toBe("Refused.");
  });

  it("ignores a code it does not know", () => {
    expect(projectActiveInSpaces(problem("forbidden"), () => [])).toBeUndefined();
  });
});

describe("flattenName", () => {
  it("makes a name one line a heading cannot open", () => {
    expect(flattenName("Team\n## Forged\r\n\u0007heading")).toBe("Team ## Forged heading");
    expect(flattenName("  a b  ")).toBe("a b");
  });

  it("bounds the length", () => {
    expect(flattenName("x".repeat(300))).toHaveLength(100);
  });

  it("is applied to the name of a described space", () => {
    expect(describeSpace({ id: "spc_1", name: "A\n## B", role: "admin" })).toBe(
      "A ## B (`spc_1`, role admin)",
    );
  });
});

describe("disclosedSpaces", () => {
  const search = (required: string[] = []) => ({
    name: "search",
    inputSchema: { type: "object", properties: { space_id: { type: "string" } }, required },
  });
  const answer = { structuredContent: { searched_spaces: ["spc_a", "spc_b"] } };

  it("names the spaces a search that named none went through", () => {
    expect(disclosedSpaces(search(), {}, answer)).toEqual(["spc_a", "spc_b"]);
    expect(disclosedSpaces(search(), { space_id: "spc_a" }, answer)).toBeUndefined();
    expect(disclosedSpaces(search(["space_id"]), {}, answer)).toBeUndefined();
    expect(disclosedSpaces({ name: "search" }, {}, answer)).toBeUndefined();
  });

  it("names the spaces a refused operation tells of, never those of an answer", () => {
    const result = { _meta: { [ACTIVE_SPACES_META_KEY]: ["spc_c"] } };
    const operation = { name: "invoke_operation" };
    expect(disclosedSpaces(operation, {}, { ...result, isError: true })).toEqual(["spc_c"]);
    expect(disclosedSpaces(operation, {}, result)).toBeUndefined();
  });
});
