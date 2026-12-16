// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { agentFilterOptions, readAgentParam } from "../agent-filter";

describe("readAgentParam", () => {
  it("keeps a package id and drops anything else", () => {
    expect(readAgentParam("@acme/email-sorter")).toBe("@acme/email-sorter");
    expect(readAgentParam("email-sorter")).toBeUndefined();
    expect(readAgentParam("")).toBeUndefined();
    expect(readAgentParam(null)).toBeUndefined();
  });
});

describe("agentFilterOptions", () => {
  const agents = [
    { id: "@acme/zeta", display_name: "Zeta" },
    { id: "@acme/alpha", display_name: "alpha" },
  ];

  it("lists the agents by name", () => {
    expect(agentFilterOptions(agents, undefined)).toEqual([
      { value: "@acme/alpha", label: "alpha" },
      { value: "@acme/zeta", label: "Zeta" },
    ]);
  });

  it("names an agent without a display name by its id", () => {
    expect(agentFilterOptions([{ id: "@acme/bare" }], undefined)).toEqual([
      { value: "@acme/bare", label: "@acme/bare" },
    ]);
  });

  it("offers the chosen agent first when the index does not list it", () => {
    expect(agentFilterOptions(agents, "@acme/gone")[0]).toEqual({
      value: "@acme/gone",
      label: "@acme/gone",
    });
    expect(agentFilterOptions(agents, "@acme/zeta")).toHaveLength(2);
  });
});
