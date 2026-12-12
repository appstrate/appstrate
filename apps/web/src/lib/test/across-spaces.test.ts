// SPDX-License-Identifier: Apache-2.0

/** What lists spanning spaces share: the address a row of another space opens. */

import { describe, expect, it } from "bun:test";
import { detailElsewhere, linkedSpacePath, rowSpace } from "../across-spaces.ts";

describe("rowSpace", () => {
  it("opens a row listed in the current space there", () => {
    expect(rowSpace(["spc_1", "spc_2"], "spc_2")).toBe("spc_2");
  });

  it("opens the first space of a row the current space does not list", () => {
    expect(rowSpace(["spc_1", "spc_2"], "spc_3")).toBe("spc_1");
    expect(rowSpace(["spc_1", "spc_2"], null)).toBe("spc_1");
    expect(rowSpace(undefined, "spc_1")).toBeUndefined();
  });
});

describe("linkedSpacePath", () => {
  it("leaves a link without a row space, or in the row's space, as it was", () => {
    expect(linkedSpacePath("/o/acme/s/spc_1/agents/@a/x", undefined)).toBe(
      "/o/acme/s/spc_1/agents/@a/x",
    );
    expect(linkedSpacePath("/o/acme/s/spc_1/agents/@a/x", "spc_1")).toBe(
      "/o/acme/s/spc_1/agents/@a/x",
    );
  });

  it("leaves a package sheet, which names no space, as it is", () => {
    expect(linkedSpacePath("/o/acme/packages/@a/x#files", "spc_2")).toBe(
      "/o/acme/packages/@a/x#files",
    );
  });

  it("retargets a page of another space to the row's space, query and hash kept", () => {
    expect(
      linkedSpacePath("/o/acme/s/spc_1/agents/@a/x?section=connections#configuration", "spc_2"),
    ).toBe("/o/acme/s/spc_2/agents/@a/x?section=connections#configuration");
  });

  it("keeps a page under `all` when its route accepts `all`, query and hash kept", () => {
    expect(
      linkedSpacePath("/o/acme/s/all/agents/@a/x?section=connections#configuration", "spc_2"),
    ).toBe("/o/acme/s/all/agents/@a/x?section=connections#configuration");
    expect(linkedSpacePath("/o/acme/s/all/integrations/@a/x", "spc_2")).toBe(
      "/o/acme/s/all/integrations/@a/x",
    );
  });

  it("retargets under `all` a route that accepts no `all`", () => {
    expect(linkedSpacePath("/o/acme/s/all/settings", "spc_2")).toBe("/o/acme/s/spc_2/settings");
  });

  it("keeps a single-space resource under `all`, where its page finds its space", () => {
    expect(linkedSpacePath("/o/acme/s/all/schedules/sch_1", "spc_2")).toBe(
      "/o/acme/s/all/schedules/sch_1",
    );
    expect(linkedSpacePath("/o/acme/s/all/agents/@a/x/runs/run_1#logs", "spc_2")).toBe(
      "/o/acme/s/all/agents/@a/x/runs/run_1#logs",
    );
  });

  it("leaves an address outside the Studio as it was", () => {
    expect(linkedSpacePath("/o/acme/settings/members", "spc_2")).toBe("/o/acme/settings/members");
  });
});

describe("detailElsewhere", () => {
  const target = "/o/acme/s/spc_a/agents/@acme/a?section=connections#configuration";
  const placements = ["spc_b", "spc_c"];
  const open = () => true;

  it("keeps the page, query and hash, opening the next enterable placement after the refusal", () => {
    expect(detailElsewhere(placements, target, "spc_a", open)).toBe(
      "/o/acme/s/spc_b/agents/@acme/a?section=connections#configuration",
    );
    const inC = "/o/acme/s/spc_c/agents/@acme/a?section=connections#configuration";
    expect(detailElsewhere(placements, target, "spc_b", open)).toBe(inC);
    expect(detailElsewhere(placements, target, "spc_a", (id) => id !== "spc_b")).toBe(inC);
  });

  it("stops after the last refusal, or without a current space", () => {
    expect(detailElsewhere(placements, target, "spc_c", open)).toBeNull();
    expect(detailElsewhere(placements, target, null, open)).toBeNull();
  });
});
