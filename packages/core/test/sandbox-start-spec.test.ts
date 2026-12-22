// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { SANDBOX_ID_RE, assertSandboxId, assertSandboxStartSpec } from "../src/platform-types.ts";

const SPEC = {
  id: "run_1",
  resources: { memoryBytes: 1_073_741_824, nanoCpus: 1_000_000_000 },
  maxLifetimeSeconds: 600,
};

describe("the sandbox id rule", () => {
  it("accepts every id the platform mints, from 1 to 64 characters", () => {
    for (const id of [
      `run_${crypto.randomUUID()}`,
      "connect_0123456789abcdef01234567",
      "a",
      "a".repeat(64),
    ]) {
      expect(SANDBOX_ID_RE.test(id)).toBe(true);
      expect(() => assertSandboxId(id)).not.toThrow();
    }
  });

  it("refuses an id that could leave a path, a URL segment or a container name", () => {
    for (const id of [
      "",
      "a".repeat(65),
      "_a",
      "-a",
      ".",
      "..",
      "a.b",
      "a/b",
      "a%2Fb",
      "a b",
      "a\n",
    ]) {
      expect(() => assertSandboxId(id)).toThrow("Invalid sandbox id");
    }
  });
});

describe("assertSandboxStartSpec", () => {
  it("accepts a sized run and a run without a size", () => {
    expect(() => assertSandboxStartSpec(SPEC)).not.toThrow();
    expect(() => assertSandboxStartSpec({ ...SPEC, resources: null })).not.toThrow();
  });

  it("refuses an invalid id, size or lifetime", () => {
    expect(() => assertSandboxStartSpec({ ...SPEC, id: "../x" })).toThrow("Invalid sandbox id");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        assertSandboxStartSpec({ ...SPEC, resources: { ...SPEC.resources, memoryBytes: bad } }),
      ).toThrow("Invalid sandbox resources: memoryBytes");
      expect(() =>
        assertSandboxStartSpec({ ...SPEC, resources: { ...SPEC.resources, nanoCpus: bad } }),
      ).toThrow("Invalid sandbox resources: nanoCpus");
      expect(() => assertSandboxStartSpec({ ...SPEC, maxLifetimeSeconds: bad })).toThrow(
        "Invalid sandbox lifetime",
      );
    }
  });
});
