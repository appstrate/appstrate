// SPDX-License-Identifier: Apache-2.0

/**
 * Bearer-only auth gate: the allowlisted bearer strategies pass, an end-user's token on the
 * credential proxy only; a cookie session, an unknown id and the bearer of a run or a message do not.
 */

import { describe, expect, it } from "bun:test";
import { assertBearerOnly } from "../../../src/lib/bearer-only.ts";

describe("assertBearerOnly", () => {
  for (const authMethod of ["api_key", "oauth2-instance", "oauth2-dashboard"]) {
    it(`accepts ${authMethod}`, () => {
      expect(() => assertBearerOnly(authMethod, "Credential proxy")).not.toThrow();
    });
  }

  it("accepts an end-user's token on the credential proxy, not on the LLM proxy", () => {
    expect(() => assertBearerOnly("oauth2-end-user", "Credential proxy")).not.toThrow();
    expect(() => assertBearerOnly("oauth2-end-user", "LLM proxy")).toThrow(/oauth2-end-user/);
  });

  for (const authMethod of ["session", "run-tools", "unknown-strategy", undefined]) {
    it(`rejects ${String(authMethod)}, naming the surface`, () => {
      expect(() => assertBearerOnly(authMethod, "LLM proxy")).toThrow(/^LLM proxy does not accept/);
    });
  }
});
