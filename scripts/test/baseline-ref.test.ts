// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { BASELINE_REPO_PATH, parseAgainstArg, readBaselineAtRef } from "../lib/baseline-ref.ts";

const repoRoot = resolve(import.meta.dir, "../..");

describe("parseAgainstArg", () => {
  it("returns null when the flag is absent", () => {
    expect(parseAgainstArg(["--update-baseline"])).toBeNull();
  });

  it("reads the spaced and the equals forms", () => {
    expect(parseAgainstArg(["--against", "v1.0.0-beta.74"])).toBe("v1.0.0-beta.74");
    expect(parseAgainstArg(["--against=v1.0.0-beta.74"])).toBe("v1.0.0-beta.74");
  });

  it("refuses a flag without a ref", () => {
    expect(() => parseAgainstArg(["--against"])).toThrow(/needs a git ref/);
    expect(() => parseAgainstArg(["--against", "--update-baseline"])).toThrow(/needs a git ref/);
    expect(() => parseAgainstArg(["--against="])).toThrow(/needs a git ref/);
  });
});

describe("readBaselineAtRef", () => {
  it("fails clearly on a ref that does not exist", () => {
    expect(() => readBaselineAtRef("no-such-ref-9f3a", repoRoot)).toThrow(/does not exist/);
  });

  it("reads the baseline JSON at an existing ref", () => {
    const text = readBaselineAtRef("HEAD", repoRoot);
    expect(JSON.parse(text).paths).toBeDefined();
    expect(BASELINE_REPO_PATH).toBe("apps/api/src/openapi/baseline.json");
  });
});
