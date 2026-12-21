// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { versionEtag } from "../src/etag.ts";

describe("versionEtag", () => {
  it("quotes the version as a strong tag", () => {
    for (const version of [0, 42, Number.MAX_SAFE_INTEGER]) {
      expect(versionEtag(version)).toBe(`"${version}"`);
    }
  });
});
