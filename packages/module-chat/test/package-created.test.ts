// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  packageCreatedByImport,
  packageCreatedByOperation,
  packagePageHref,
} from "../src/ui/package-created.ts";

describe("packageCreatedByOperation", () => {
  it.each([
    ["agent", "/agents/@acme/triage"],
    ["skill", "/skills/@acme/triage"],
    ["integration", "/integrations/@acme/triage"],
  ] as const)("reads a %s create's 201 body and links its page", (type, href) => {
    const created = packageCreatedByOperation(type, {
      status: 201,
      body: { id: "@acme/triage" },
    });
    expect(created).toEqual({ packageId: "@acme/triage", type });
    expect(packagePageHref(created!)).toBe(href);
  });

  it("names nothing for a body without an id", () => {
    expect(packageCreatedByOperation("skill", { body: {} })).toBeNull();
    expect(packageCreatedByOperation("skill", null)).toBeNull();
  });
});

describe("packageCreatedByImport", () => {
  it("reads the root and the root's type of a bundle import", () => {
    expect(
      packageCreatedByImport({ root_package_id: "@acme/server", root_type: "integration" }),
    ).toEqual({ packageId: "@acme/server", type: "integration" });
  });

  it("names nothing without a known root type", () => {
    expect(packageCreatedByImport({ root_package_id: "@acme/x" })).toBeNull();
    expect(packageCreatedByImport({ root_package_id: "@acme/x", root_type: "tool" })).toBeNull();
    expect(packageCreatedByImport({ error: "refused" })).toBeNull();
  });
});
