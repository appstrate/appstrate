// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  assertOauthClientDefaultEntry,
  parseOauthClientDefaults,
} from "../../../src/lib/oauth-client-defaults.ts";

describe("oauth client defaults map", () => {
  it("reads an object of string client ids", () => {
    expect(parseOauthClientDefaults({ primary: "c1", other: "c2" })).toEqual({
      primary: "c1",
      other: "c2",
    });
    expect(parseOauthClientDefaults({})).toEqual({});
  });

  it.each([[null], [[]], ["x"], [{ primary: 1 }], [{ primary: null }], [{ primary: "" }]])(
    "fails loudly on the malformed value %j",
    (value) => {
      expect(() => parseOauthClientDefaults(value)).toThrow();
    },
  );

  it("refuses an entry with an empty key or client id before it is written", () => {
    expect(() => assertOauthClientDefaultEntry("primary", "c1")).not.toThrow();
    expect(() => assertOauthClientDefaultEntry("", "c1")).toThrow();
    expect(() => assertOauthClientDefaultEntry("primary", "")).toThrow();
  });
});
