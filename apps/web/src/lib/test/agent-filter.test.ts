// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { agentChoices, isPackageId } from "../agent-filter";
import { readList } from "../list-params";

const agent = (id: string, display_name?: string) => ({
  id,
  display_name,
  icon: null,
  color: null,
});

describe("isPackageId", () => {
  it("admits a package id from the URL and nothing else", () => {
    expect(readList("@acme/email-sorter", isPackageId)).toEqual(["@acme/email-sorter"]);
    expect(readList("email-sorter", isPackageId)).toEqual([]);
    expect(readList(null, isPackageId)).toEqual([]);
  });
});

describe("agentChoices", () => {
  it("lists the agents by name", () => {
    const labels = agentChoices(
      [agent("@acme/zeta", "Zeta"), agent("@acme/alpha", "alpha")],
      undefined,
    );
    expect(labels.map((choice) => choice.label)).toEqual(["alpha", "Zeta"]);
  });

  it("names agents that share a name by their package name, or their id when that is shared too", () => {
    const labels = (ids: string[]) =>
      agentChoices(
        [...ids.map((id) => agent(id, "Sorter")), agent("@acme/zeta", "Zeta")],
        undefined,
      ).map((choice) => choice.label);
    expect(labels(["@acme/sorter-a", "@acme/sorter-b"])).toEqual([
      "Sorter (sorter-a)",
      "Sorter (sorter-b)",
      "Zeta",
    ]);
    expect(labels(["@acme/sorter", "@team/sorter"])).toEqual([
      "Sorter (@acme/sorter)",
      "Sorter (@team/sorter)",
      "Zeta",
    ]);
  });

  it("offers the chosen agent first when the index does not list it", () => {
    const choices = agentChoices([agent("@acme/zeta", "Zeta")], "@acme/gone");
    expect(choices[0]).toEqual({ id: "@acme/gone", label: "@acme/gone", icon: null, color: null });
    expect(agentChoices([agent("@acme/zeta", "Zeta")], "@acme/zeta")).toHaveLength(1);
  });
});
