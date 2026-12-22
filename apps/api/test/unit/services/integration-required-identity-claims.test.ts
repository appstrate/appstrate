// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS §7.4 `required_identity_claims`: `extractIdentity` refuses a source that lacks one. The
 * field names the claims as the SOURCE does, not the AFPS keys `identity_claims` maps them to.
 * Pure function, no DB.
 */

import { describe, it, expect } from "bun:test";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { ApiError } from "@appstrate/core/api-errors";
import { extractIdentity } from "../../../src/services/integration-connections.ts";

function manifestWith({
  required,
  identityClaims,
}: {
  required?: string[];
  identityClaims?: Record<string, string>;
}): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    source: { kind: "none" },
    auths: {
      session: {
        type: "oauth2",
        delivery: { http: { in: "header", name: "Authorization", value: "Bearer x" } },
        ...(identityClaims ? { identity_claims: identityClaims } : {}),
        ...(required ? { required_identity_claims: required } : {}),
      },
    },
  } as unknown as IntegrationManifest;
}

/** The refusal of `source`, or `null` when an identity is resolved. */
function refusalOf(m: IntegrationManifest, source: Record<string, unknown>): ApiError | null {
  try {
    extractIdentity(m, "session", source);
    return null;
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
}

describe("extractIdentity — required_identity_claims (AFPS §7.4)", () => {
  it("requires nothing when the manifest declares none", () => {
    expect(refusalOf(manifestWith({}), {})).toBeNull();
    expect(refusalOf(manifestWith({ required: [] }), {})).toBeNull();
  });

  it("refuses an absent, null or empty claim, and accepts any other value", () => {
    const m = manifestWith({ required: ["sub"], identityClaims: { sub: "$.sub" } });
    for (const source of [{}, { sub: undefined }, { sub: null }, { sub: "" }]) {
      expect(refusalOf(m, source)?.code).toBe("identity_claims_missing");
    }
    for (const sub of ["u-1", 0, false]) expect(refusalOf(m, { sub })).toBeNull();
  });

  it("names every missing claim, and only those, without blaming an identity provider", () => {
    const m = manifestWith({ required: ["email", "sub", "org_id"] });
    const refusal = refusalOf(m, { email: "a@b.co" })!;
    expect(refusal.status).toBe(400);
    expect(refusal.message).toContain("'sub', 'org_id'");
    expect(refusal.message).not.toContain("'email'");
    expect(refusal.message).not.toMatch(/idp|provider/i);
  });

  it("reads the claim by its source name, whatever AFPS key it is mapped to", () => {
    for (const path of ["$.sub", "$['sub']"]) {
      const m = manifestWith({ required: ["sub"], identityClaims: { account_id: path } });
      expect(refusalOf(m, { sub: "u-1" })).toBeNull();
      expect(refusalOf(m, { account_id: "u-1" })?.message).toContain("'sub'");
    }
  });

  it("needs no mapping: a claim the source carries is enough", () => {
    const m = manifestWith({ required: ["email"] });
    expect(refusalOf(m, { email: "x@y.com" })).toBeNull();
    expect(refusalOf(m, {})?.message).toContain("'email'");
  });

  it("accepts a nested value only when it is mapped to a key of the required name", () => {
    const source = { user: { email: "x@y.com" } };
    const under = (key: string) =>
      manifestWith({ required: ["email"], identityClaims: { [key]: "$.user.email" } });
    expect(refusalOf(under("email"), source)).toBeNull();
    expect(refusalOf(under("primary_email"), source)?.message).toContain("'email'");
  });
});
