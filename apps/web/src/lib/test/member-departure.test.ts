// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { departureFixHref, departureFixSection } from "../member-departure.ts";

const space = { id: "spc_team", name: "Sales" };

describe("departureFixSection", () => {
  it("sends a schedule of the member naming none of their connections to its identity", () => {
    expect(departureFixSection({ cause: "actor_left_org" })).toBe("identity");
  });

  const owned = { cause: "actor_left_org" as const, lost_integrations: ["@a/gmail"] };

  it("sends a schedule of the member to its identity even when it names their connections", () => {
    expect(departureFixSection(owned)).toBe("identity");
  });

  it("sends a schedule of another actor on a shared connection to its connections", () => {
    expect(departureFixSection({ cause: "connection_unshared" })).toBe("connections");
  });
});

describe("departureFixHref", () => {
  const item = { id: "sch_1", cause: "actor_left_org" as const, lost_integrations: [], space };

  it("stays in the space the page stands in", () => {
    expect(departureFixHref(item, { org: "acme", space: "spc_team" })).toStartWith(
      "/o/acme/s/spc_team/schedules/sch_1",
    );
  });

  it("opens the schedule in its own space from another one", () => {
    expect(departureFixHref(item, { org: "acme", space: "spc_other" })).toStartWith(
      "/o/acme/s/spc_team/schedules/sch_1?scheduleSettings=identity#settings",
    );
  });

  it("keeps the schedule under « Tous les espaces », which reads it across spaces", () => {
    expect(departureFixHref(item, { org: "acme", space: "all" })).toStartWith(
      "/o/acme/s/all/schedules/sch_1",
    );
  });
});
