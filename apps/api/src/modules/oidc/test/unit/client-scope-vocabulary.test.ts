// SPDX-License-Identifier: Apache-2.0

/**
 * The scope vocabulary an OAuth client may register at, per client level
 * (issue #1372).
 *
 * `invalidScopesIn` is the single predicate behind `assertValidScopes`, which
 * every registration path funnels through (`createClient`,
 * `createInstanceClientFromEnv`, `updateClient`) and which
 * `instance-client-sync` consults before offering an operator a destructive
 * remedy. Pure — no DB — so the level matrix is asserted here rather than
 * through three integration flows.
 */

import { describe, it, expect } from "bun:test";
import { invalidScopesIn } from "../../services/oauth-admin.ts";

describe("client scope vocabulary", () => {
  it("admits a member-only scope on instance and org clients", () => {
    const scopes = ["openid", "runs:read-all", "schedules:read", "agents:delete"];
    expect(invalidScopesIn(scopes, "org")).toEqual([]);
    expect(invalidScopesIn(scopes, "instance")).toEqual([]);
  });

  it("refuses on a space client a scope its tokens cannot carry", () => {
    const scopes = ["openid", "runs:read", "credential-proxy:call-own"];
    const refused = ["runs:read-all", "schedules:read", "credential-proxy:call", "llm-proxy:call"];
    expect(invalidScopesIn([...scopes, ...refused], "space")).toEqual(refused);
  });

  it("refuses a scope outside the vocabulary at every level", () => {
    for (const level of ["instance", "org", "space"] as const) {
      const scopes = ["api-keys:create", "agents:share", "oauth-clients:write", "spaces:write"];
      expect(invalidScopesIn(scopes, level)).toEqual(scopes);
    }
  });

  it("has nothing to validate for an absent or empty scope list", () => {
    expect(invalidScopesIn(undefined, "space")).toEqual([]);
    expect(invalidScopesIn([], "space")).toEqual([]);
  });
});
