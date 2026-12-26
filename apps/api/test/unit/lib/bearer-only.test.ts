// SPDX-License-Identifier: Apache-2.0

/**
 * Bearer-only auth gate.
 *
 * Both surfaces accept the three allowlisted bearer strategies and reject cookie
 * sessions / unknown ids. Outside the list, the credential proxy alone admits a bearer DECLARED
 * `serverMinted`, never a strategy's id.
 */

import { describe, expect, it } from "bun:test";
import {
  assertBearerOnly,
  isBearerOnlyCaller,
  type BearerOnlySurface,
} from "../../../src/lib/bearer-only.ts";

const SURFACES: BearerOnlySurface[] = ["credential-proxy", "llm-proxy"];
/** The bearer a run's or a message's tools call the platform with. */
const RUN_BEARER = { authMethod: "run-tools", serverMinted: true };

describe("assertBearerOnly", () => {
  for (const surface of SURFACES) {
    for (const authMethod of ["api_key", "oauth2-instance", "oauth2-dashboard"]) {
      it(`${surface} accepts ${authMethod}`, () => {
        expect(() => assertBearerOnly({ authMethod }, surface)).not.toThrow();
      });
    }

    for (const authMethod of ["session", "unknown-strategy", undefined]) {
      it(`${surface} rejects ${String(authMethod)} without a capability`, () => {
        expect(() => assertBearerOnly({ authMethod }, surface)).toThrow();
      });
    }
  }

  it("the credential proxy accepts a server-minted bearer, whatever its auth method", () => {
    expect(isBearerOnlyCaller(RUN_BEARER, "credential-proxy")).toBe(true);
    expect(isBearerOnlyCaller({ serverMinted: true }, "credential-proxy")).toBe(true);
  });

  it("the LLM proxy refuses a server-minted bearer", () => {
    expect(() => assertBearerOnly(RUN_BEARER, "llm-proxy")).toThrow();
  });

  it("a capability declared false admits nothing", () => {
    expect(
      isBearerOnlyCaller({ authMethod: "session", serverMinted: false }, "credential-proxy"),
    ).toBe(false);
  });
});
