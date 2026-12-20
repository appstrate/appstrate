// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { isInAppHref } from "../src/transcript/transcript-links.ts";

describe("isInAppHref", () => {
  it("is true only for a hash or a single-slash path", () => {
    expect(isInAppHref("/runs/1")).toBe(true);
    expect(isInAppHref("#top")).toBe(true);
    expect(isInAppHref("//evil.example")).toBe(false);
    expect(isInAppHref("/\\evil.example")).toBe(false);
    expect(isInAppHref("https://x.example")).toBe(false);
    expect(isInAppHref("mailto:a@b.c")).toBe(false);
  });
});
