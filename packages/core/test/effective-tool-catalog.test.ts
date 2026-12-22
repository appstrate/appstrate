// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { validateAgentIntegrationScopes, type IntegrationManifest } from "../src/integration.ts";

function manifest(opts: { declared?: string[]; open?: boolean }): IntegrationManifest {
  return {
    schema_version: "0.1",
    type: "integration",
    name: "@me/remote",
    version: "1.0.0",
    display_name: "Remote",
    source: { kind: "remote", url: "https://mcp.example.com/mcp" },
    ...(opts.declared
      ? { tools_policy: Object.fromEntries(opts.declared.map((n) => [n, {}])) }
      : {}),
    ...(opts.open ? { allow_undeclared_tools: true } : {}),
  } as unknown as IntegrationManifest;
}

/** Declares `d`, hides `h`; the catalog is open or closed as asked. */
const hiddenManifest = (open: boolean) =>
  ({ ...manifest({ declared: ["d"], open }), hidden_tools: ["h"] }) as IntegrationManifest;

describe("validateAgentIntegrationScopes — approved tools and empty catalogs", () => {
  const sel = (tools: string[]) => ({ id: "@me/remote", tools });
  it("approved names count as known on a closed catalog", () => {
    const m = manifest({ declared: ["d"] });
    expect(validateAgentIntegrationScopes(sel(["u"]), m)).toHaveLength(1);
    expect(validateAgentIntegrationScopes(sel(["u"]), m, { approvedTools: ["u"] })).toEqual([]);
  });
  it('an open catalog still accepts "*" and explicit names', () => {
    const m = manifest({ open: true });
    expect(validateAgentIntegrationScopes({ id: "@me/remote", tools: "*" }, m)).toEqual([]);
    expect(validateAgentIntegrationScopes(sel(["x"]), m)).toEqual([]);
  });
  it("an approved hidden name never validates", () => {
    const errors = validateAgentIntegrationScopes(sel(["h"]), hiddenManifest(false), {
      approvedTools: ["h"],
    });
    expect(errors.map((e) => e.code)).toEqual(["unknown_tool"]);
  });
  it("a withheld name is refused as changed on a closed catalog, declared or approved", () => {
    const m = manifest({ declared: ["d"] });
    const codes = (tools: string[]) =>
      validateAgentIntegrationScopes(sel(tools), m, {
        approvedTools: ["u"],
        withheldTools: ["d", "u"],
      }).map((e) => e.code);
    expect(codes(["d"])).toEqual(["tool_definition_changed"]);
    expect(codes(["u"])).toEqual(["tool_definition_changed"]);
    expect(codes(["x"])).toEqual(["unknown_tool"]);
    expect(validateAgentIntegrationScopes(sel(["d"]), m, { withheldTools: [] })).toEqual([]);
  });
  it("a withheld name is refused as changed on an open catalog too", () => {
    const m = manifest({ open: true, declared: ["d"] });
    const errors = validateAgentIntegrationScopes(sel(["d", "u", "x"]), m, {
      withheldTools: ["d", "u"],
    });
    expect(errors.map((e) => [e.code, e.message.includes("approved again")])).toEqual([
      ["tool_definition_changed", true],
      ["tool_definition_changed", true],
    ]);
  });
  it("only local and none sources declaring no tools skip the name check (AFPS §7.1)", () => {
    for (const [source, refused] of [
      [{ kind: "local", server: { type: "binary", entry_point: "x" } }, false],
      [{ kind: "none" }, false],
      [{ kind: "remote", url: "https://mcp.example.com/mcp" }, true],
      [undefined, true],
    ] as const) {
      const m = { ...manifest({}), source } as unknown as IntegrationManifest;
      const codes = validateAgentIntegrationScopes(sel(["x"]), m).map((e) => e.code);
      expect({ kind: source?.kind, codes }).toEqual({
        kind: source?.kind,
        codes: refused ? ["unknown_tool"] : [],
      });
    }
  });
});
