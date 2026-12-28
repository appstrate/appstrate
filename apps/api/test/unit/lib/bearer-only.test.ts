// SPDX-License-Identifier: Apache-2.0

/**
 * Bearer-only auth gate: the three allowlisted bearer strategies pass; a cookie session, an unknown
 * id and the bearer of a run or a message do not.
 */

import { describe, expect, it } from "bun:test";
import { assertBearerOnly } from "../../../src/lib/bearer-only.ts";

describe("assertBearerOnly", () => {
  for (const authMethod of ["api_key", "oauth2-instance", "oauth2-dashboard"]) {
    it(`accepts ${authMethod}`, () => {
      expect(() => assertBearerOnly(authMethod, "Credential proxy")).not.toThrow();
    });
  }

  for (const authMethod of ["session", "run-tools", "unknown-strategy", undefined]) {
    it(`rejects ${String(authMethod)}, naming the surface`, () => {
      expect(() => assertBearerOnly(authMethod, "LLM proxy")).toThrow(/^LLM proxy does not accept/);
    });
  }
});
