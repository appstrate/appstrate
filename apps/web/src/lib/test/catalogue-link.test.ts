// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  catalogueHref,
  catalogueKindAt,
  catalogueKindAddress,
  catalogueListAddress,
  catalogueViewOf,
  isCatalogueKind,
} from "../catalogue-link.ts";

describe("catalogueHref", () => {
  it("opens Découvrir on the kind", () => {
    expect(catalogueHref("acme", "skill")).toBe("/o/acme/catalogue/skill");
  });

  it("opens an integration on its own kind", () => {
    expect(catalogueHref("acme", "integration")).toBe("/o/acme/catalogue/integration");
  });
});

describe("catalogueKindAddress", () => {
  it("keeps the view, the other params and the hash", () => {
    const from = { search: "?view=spaces&q=radar&state=active", hash: "#tab" };
    expect(catalogueKindAddress("acme", "integration", from)).toBe(
      "/o/acme/catalogue/integration?view=spaces&q=radar&state=active#tab",
    );
  });

  it("adds nothing when the address has no query", () => {
    expect(catalogueKindAddress("acme", "agent", { search: "", hash: "" })).toBe(
      "/o/acme/catalogue/agent",
    );
  });
});

describe("catalogueListAddress", () => {
  it("keeps search and filters on a kind change", () => {
    const search = "?view=spaces&q=radar&state=active";
    expect(catalogueListAddress("acme", "skill", "spaces", search)).toBe(
      "/o/acme/catalogue/skill?view=spaces&q=radar&state=active",
    );
  });

  it("drops the state filter when the view changes, either way", () => {
    expect(
      catalogueListAddress("acme", "agent", "discover", "?view=spaces&q=radar&state=active"),
    ).toBe("/o/acme/catalogue/agent?q=radar");
    expect(catalogueListAddress("acme", "agent", "spaces", "?origin=local&state=active")).toBe(
      "/o/acme/catalogue/agent?origin=local&view=spaces",
    );
  });

  it("writes Découvrir as no view at all", () => {
    expect(catalogueListAddress("acme", "integration", "discover", "")).toBe(
      "/o/acme/catalogue/integration",
    );
  });
});

describe("catalogue addresses", () => {
  it("name a kind, and a view in the query", () => {
    expect(isCatalogueKind("integration")).toBe(true);
    expect(catalogueViewOf("")).toBe("discover");
    expect(catalogueViewOf("?q=radar")).toBe("discover");
    expect(catalogueViewOf("?view=spaces&q=radar")).toBe("spaces");
  });

  it("refuse a kind or a view the catalogue does not have", () => {
    expect(isCatalogueKind("all")).toBe(false);
    expect(isCatalogueKind("agents")).toBe(false);
    // One address per view: Découvrir is the param's absence, and the param is named once.
    expect(catalogueViewOf("?view=discover")).toBeNull();
    expect(catalogueViewOf("?view=")).toBeNull();
    expect(catalogueViewOf("?view=SPACES")).toBeNull();
    expect(catalogueViewOf("?view=spaces&view=spaces")).toBeNull();
  });
});

describe("catalogueKindAt", () => {
  const typeOf = (id: string) => (id === "@a/x" ? ("agent" as const) : undefined);

  it("names a kind's list", () => {
    expect(catalogueKindAt("catalogue/skill", typeOf)).toBe("skill");
    expect(catalogueKindAt("catalogue/bogus", typeOf)).toBeUndefined();
  });

  it("names the kind of the package a sheet shows, a version of it included", () => {
    expect(catalogueKindAt("packages/@a/x", typeOf)).toBe("agent");
    expect(catalogueKindAt("packages/@a/x/versions/1.0.0", typeOf)).toBe("agent");
    // Not in the library (yet): nothing is marked.
    expect(catalogueKindAt("packages/@b/y", typeOf)).toBeUndefined();
  });

  it("names none elsewhere", () => {
    expect(catalogueKindAt("settings/members", typeOf)).toBeUndefined();
  });
});
