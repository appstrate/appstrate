// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { orgPath, studioPath } from "../addresses.ts";
import { createdPackageLanding } from "../creation-landing.ts";

const paths = {
  studio: (rest: Parameters<typeof studioPath>[1]) =>
    studioPath({ org: "acme", space: "spc_a" }, rest),
  org: (rest: Parameters<typeof orgPath>[1]) => orgPath("acme", rest),
};

describe("createdPackageLanding", () => {
  it("opens a new agent on its sheet's definition", () => {
    expect(createdPackageLanding("agent", "@acme/triage", paths)).toBe(
      "/o/acme/packages/@acme/triage#definition",
    );
  });

  it("opens a new skill on its sheet's files, where its SKILL.md is written", () => {
    expect(createdPackageLanding("skill", "@acme/notes", paths)).toBe(
      "/o/acme/packages/@acme/notes#files",
    );
  });

  it("opens a new integration on its Studio page in the creating scope", () => {
    expect(createdPackageLanding("integration", "@acme/crm", paths)).toBe(
      "/o/acme/s/spc_a/integrations/@acme/crm",
    );
  });
});
