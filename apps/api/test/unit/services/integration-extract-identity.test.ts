// SPDX-License-Identifier: Apache-2.0

/**
 * `extractIdentity` reads `identity_claims` with the manifest JSONPath dialect
 * (`@appstrate/afps-shared/jsonpath`) — the one the login engine reads its
 * selectors with. Pure function, no DB.
 */

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { ApiError } from "@appstrate/core/api-errors";
import { extractIdentity } from "../../../src/services/integration-connections.ts";

function manifestWith(identityClaims?: Record<string, string>): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    source: { kind: "none" },
    auths: {
      primary: {
        type: "oauth2",
        delivery: { http: { in: "header", name: "Authorization", value: "Bearer x" } },
        ...(identityClaims ? { identity_claims: identityClaims } : {}),
      },
    },
  } as unknown as IntegrationManifest;
}

describe("extractIdentity", () => {
  it("reads indices and quoted members, which the old dot-split reader missed", () => {
    const m = manifestWith({
      account_id: "$.emails[0].value",
      name: "$['display name']",
    });
    const { accountId, identityClaims } = extractIdentity(m, "primary", {
      emails: [{ value: "ada@example.com" }],
      "display name": "Ada",
    });
    expect(accountId).toBe("ada@example.com");
    expect(identityClaims).toEqual({ account_id: "ada@example.com", name: "Ada" });
  });

  it("leaves a claim the provider did not return out of the bag", () => {
    const m = manifestWith({ account_id: "$.login", email: "$.email" });
    const { identityClaims } = extractIdentity(m, "primary", { login: "ada" });
    expect(identityClaims).toEqual({ account_id: "ada" });
    expect("email" in identityClaims).toBe(false);
  });

  it("keys the account on the snake_case `account_id` claim only", () => {
    const source = { login: "ada", email: "ada@example.com" };
    const snake = extractIdentity(manifestWith({ account_id: "$.login" }), "primary", source);
    expect(snake.accountId).toBe("ada");
    // A camelCase `accountId` is an ordinary claim, not the account key.
    const camel = extractIdentity(manifestWith({ accountId: "$.login" }), "primary", source);
    expect(camel.accountId).toBe("ada@example.com");
    expect(camel.identityClaims).toEqual({ accountId: "ada" });
  });

  it("names the connection after a readable identity, never after the opaque `sub`", () => {
    const subOnly = extractIdentity(manifestWith(), "primary", { sub: "CE5tGXJm4HqC9msnAb4pCw4" });
    expect(subOnly.accountId).toBe("CE5tGXJm4HqC9msnAb4pCw4");
    expect(subOnly.identityLabel).toBeUndefined();

    const email = extractIdentity(manifestWith(), "primary", {
      sub: "CE5tGXJm4HqC9msnAb4pCw4",
      email: "ada@example.com",
    });
    expect(email.accountId).toBe("ada@example.com");
    expect(email.identityLabel).toBe("ada@example.com");

    const declared = extractIdentity(manifestWith({ account_id: "$.login" }), "primary", {
      sub: "CE5tGXJm4HqC9msnAb4pCw4",
      login: "ada",
    });
    expect(declared.accountId).toBe("ada");
    expect(declared.identityLabel).toBe("ada");
  });

  it("falls back to the 'default' account id when the provider exposed no identity", () => {
    const { accountId } = extractIdentity(manifestWith(), "primary", { access_token: "t" });
    expect(accountId).toBe("default");
  });

  it("fails the connect with invalid_config on a path outside the subset", () => {
    const m = manifestWith({ account_id: "$..login" });
    let caught: unknown;
    try {
      extractIdentity(m, "primary", { login: "ada" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).code).toBe("invalid_config");
    expect((caught as ApiError).message).toContain("auths.primary.identity_claims.account_id");
  });
});
