// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for validateInlineManifest — all caps + structural dispatch.
 */

import { describe, it, expect } from "bun:test";
import { validateInlineManifest } from "../../src/services/inline-manifest-validation.ts";
import type { InlineRunLimits } from "../../src/services/run-limits.ts";

const defaults: InlineRunLimits = {
  rate_per_min: 60,
  manifest_bytes: 65536,
  prompt_bytes: 200_000,
  max_skills: 20,
  retention_days: 30,
};

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "@acme/inline-test",
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    display_name: "Inline Test",
    author: "ACME",
    ...overrides,
  };
}

describe("validateInlineManifest — happy path", () => {
  it("accepts a minimal valid agent manifest", () => {
    const result = validateInlineManifest({
      manifest: baseManifest(),
      prompt: "Do the thing.",
      limits: defaults,
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.manifest).toBeDefined();
    expect(result.canonicalManifestJson).toBeDefined();
    expect(result.canonicalManifestJson).toContain('"name":"@acme/inline-test"');
  });

  it("takes a message field its input declares, and refuses any other by name", () => {
    const naming = (message_field: string) =>
      validateInlineManifest({
        manifest: baseManifest({
          input: { schema: { type: "object", properties: { request: { type: "string" } } } },
          _meta: { "dev.appstrate/interaction": { message_field } },
        }),
        prompt: "Do the thing.",
        limits: defaults,
      });
    expect(naming("request").valid).toBe(true);
    const refused = naming("topic");
    expect(refused.valid).toBe(false);
    expect(refused.errors).toEqual([
      expect.stringMatching(/^manifest\._meta\..*message_field: .*"topic" is none.*`request`/),
    ]);
  });

  it("accepts a manifest with dependencies within caps", () => {
    const result = validateInlineManifest({
      manifest: baseManifest({
        dependencies: {
          skills: { "@sys/skill-a": "1.0.0", "@sys/skill-b": "^1" },
        },
      }),
      prompt: "Use the tools.",
      limits: defaults,
    });
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Byte caps
// ---------------------------------------------------------------------------

describe("validateInlineManifest — size caps", () => {
  it("rejects prompts larger than prompt_bytes (ASCII)", () => {
    const tight = { ...defaults, prompt_bytes: 10 };
    const result = validateInlineManifest({
      manifest: baseManifest(),
      prompt: "x".repeat(11),
      limits: tight,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("prompt: exceeds max size");
  });

  it("counts prompt bytes in utf-8 (emoji = 4 bytes each)", () => {
    // 4 bytes per emoji × 10 = 40 bytes, cap is 20 → reject.
    const tight = { ...defaults, prompt_bytes: 20 };
    const result = validateInlineManifest({
      manifest: baseManifest(),
      prompt: "😀".repeat(10),
      limits: tight,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("prompt: exceeds max size");
  });

  it("rejects non-string prompts", () => {
    const result = validateInlineManifest({
      manifest: baseManifest(),
      prompt: 123,
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("prompt: must be a string");
  });

  it("reports a missing prompt as missing, not as a type error", () => {
    const result = validateInlineManifest({
      manifest: baseManifest(),
      prompt: undefined,
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("prompt: missing");
  });

  it("points at a prompt nested inside the manifest", () => {
    const result = validateInlineManifest({
      manifest: { ...baseManifest(), prompt: "do it" },
      prompt: undefined,
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("prompt: found inside `manifest`");
  });

  it("rejects manifests larger than manifest_bytes", () => {
    const tight = { ...defaults, manifest_bytes: 100 };
    // Valid structure but padded description blows the byte cap
    const manifest = baseManifest({ description: "x".repeat(500) });
    const result = validateInlineManifest({
      manifest,
      prompt: "ok",
      limits: tight,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("manifest: exceeds max size"))).toBe(true);
  });

  it("counts manifest bytes in utf-8", () => {
    // Each emoji is 4 bytes in utf-8, while .length reports 2 codepoints.
    const emoji = "😀".repeat(10); // 40 bytes in utf-8
    const tight = { ...defaults, manifest_bytes: 80 };
    const manifest = baseManifest({ description: emoji });
    const result = validateInlineManifest({
      manifest,
      prompt: "ok",
      limits: tight,
    });
    expect(result.valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Structural validation (delegates to validateManifest)
// ---------------------------------------------------------------------------

describe("validateInlineManifest — structural", () => {
  it("rejects non-object manifest", () => {
    const result = validateInlineManifest({
      manifest: "not an object",
      prompt: "ok",
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("manifest: must be a JSON object");
  });

  it("rejects array manifest", () => {
    const result = validateInlineManifest({
      manifest: [],
      prompt: "ok",
      limits: defaults,
    });
    expect(result.valid).toBe(false);
  });

  it("rejects missing type field", () => {
    const { type: _type, ...noType } = baseManifest();
    const result = validateInlineManifest({
      manifest: noType,
      prompt: "ok",
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("type");
  });

  it("rejects malformed package name", () => {
    const result = validateInlineManifest({
      manifest: baseManifest({ name: "bad-name-no-scope" }),
      prompt: "ok",
      limits: defaults,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("@scope/name");
  });

  it("aggregates structural and cap errors in one pass", () => {
    // Structural failure (bad name) must NOT short-circuit cap checks — we
    // want every problem surfaced so the caller can fix them together.
    const tight = { ...defaults, max_skills: 1 };
    const skills: Record<string, string> = {
      "@sys/skill-a": "1.0.0",
      "@sys/skill-b": "1.0.0",
    };
    const result = validateInlineManifest({
      manifest: baseManifest({ name: "bad-name-no-scope", dependencies: { skills } }),
      prompt: "ok",
      limits: tight,
    });
    expect(result.valid).toBe(false);
    const joined = result.errors.join(" | ");
    expect(joined).toContain("name");
    expect(joined).toContain("skills: too many");
  });
});

// ---------------------------------------------------------------------------
// Dependency count caps
// ---------------------------------------------------------------------------

describe("validateInlineManifest — dependency caps", () => {
  function depsManifest(skillCount: number): Record<string, unknown> {
    const skills: Record<string, string> = {};
    for (let i = 0; i < skillCount; i++) skills[`@sys/skill-${i}`] = "1.0.0";
    return baseManifest({ dependencies: { skills } });
  }

  it("rejects too many skills", () => {
    const tight = { ...defaults, max_skills: 2 };
    const result = validateInlineManifest({
      manifest: depsManifest(3),
      prompt: "ok",
      limits: tight,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes("skills: too many"))).toBe(true);
  });

  it("accepts exactly cap-many deps", () => {
    const tight = { ...defaults, max_skills: 2 };
    const result = validateInlineManifest({
      manifest: depsManifest(2),
      prompt: "ok",
      limits: tight,
    });
    expect(result.valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Error aggregation
// ---------------------------------------------------------------------------

describe("validateInlineManifest — error aggregation", () => {
  it("reports multiple independent violations in one pass", () => {
    const tight = { ...defaults, max_skills: 0, manifest_bytes: 10 };
    const manifest = baseManifest({
      display_name: "P",
      dependencies: {
        skills: { "@x/a": "1.0.0", "@x/b": "1.0.0" },
      },
    });
    const result = validateInlineManifest({
      manifest,
      prompt: "x".repeat(tight.prompt_bytes + 1),
      limits: tight,
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
  });
});
