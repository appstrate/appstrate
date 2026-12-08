// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import {
  _resetRunLimitsForTesting,
  _setRunLimitsForTesting,
  getPlatformRunLimits,
  getInlineRunLimits,
  assertRunSizeAllowed,
  describeRunSizes,
  isRunSizeAllowed,
  resolveAgentResources,
  resolveRunTimeout,
  DEFAULT_RUN_SIZE,
  DEFAULT_RUN_TIMEOUT_SECONDS,
  type AgentResourcePolicy,
} from "../../src/services/run-limits.ts";
import { RUN_SIZES } from "@appstrate/db/schema";

describe("run-limits registry", () => {
  beforeEach(() => {
    _resetRunLimitsForTesting();
  });

  // `bun test` runs all files in one process. The last test in this file
  // calls `_setRunLimitsForTesting` with invalid params that throw inside
  // the Zod parse, leaving `platformLimits` / `inlineLimits` at null (set
  // by `beforeEach`'s reset). Integration tests that follow rely on the
  // module-level `initRunLimits()` in `helpers/app.ts` which only runs
  // once per process — they hit `getInlineRunLimits()` and crash with
  // "Run limits not initialized". Restore defaults once so siblings are
  // insulated.
  afterAll(() => {
    _setRunLimitsForTesting({}, {});
  });

  it("throws before init() to catch bootstrap-ordering bugs", () => {
    expect(() => getPlatformRunLimits()).toThrow(/not initialized/i);
    expect(() => getInlineRunLimits()).toThrow(/not initialized/i);
  });

  it("applies documented defaults when no overrides are provided", () => {
    _setRunLimitsForTesting({}, {});
    const platform = getPlatformRunLimits();
    const inline = getInlineRunLimits();

    expect(platform.timeout_ceiling_seconds).toBe(1800);
    expect(platform.per_org_global_rate_per_min).toBe(200);
    expect(platform.max_concurrent_per_org).toBe(50);
    expect(platform.max_run_size).toBe("m");

    expect(inline.rate_per_min).toBe(60);
    expect(inline.manifest_bytes).toBe(65536);
    expect(inline.prompt_bytes).toBe(200_000);
    expect(inline.max_skills).toBe(20);
    expect(inline.retention_days).toBe(30);
  });

  it("accepts partial overrides and keeps defaults for unset keys", () => {
    _setRunLimitsForTesting({ timeout_ceiling_seconds: 600 }, { rate_per_min: 10 });
    expect(getPlatformRunLimits().timeout_ceiling_seconds).toBe(600);
    expect(getPlatformRunLimits().per_org_global_rate_per_min).toBe(200);
    expect(getInlineRunLimits().rate_per_min).toBe(10);
    expect(getInlineRunLimits().manifest_bytes).toBe(65536);
  });

  it("rejects zero / negative caps (must be positive integers)", () => {
    expect(() => _setRunLimitsForTesting({ timeout_ceiling_seconds: 0 }, {})).toThrow();
    expect(() => _setRunLimitsForTesting({ max_concurrent_per_org: -1 }, {})).toThrow();
    expect(() => _setRunLimitsForTesting({}, { rate_per_min: 0 })).toThrow();
  });

  it("rejects a run size ceiling outside the size list", () => {
    expect(() => _setRunLimitsForTesting({ max_run_size: "xxl" as never }, {})).toThrow();
  });
});

/**
 * `resolveRunTimeout` is the single clamp shared by the run preflight (which
 * rewrites the manifest), the import route (which warns the author), and the
 * agent detail DTO (which shows `effective_timeout_seconds`). These cases pin
 * the contract all three depend on — a change here silently retunes billing
 * (`beforeUsage` is quoted on the effective bound) as well as the UI.
 */
describe("resolveRunTimeout", () => {
  const CEILING = 900;

  beforeEach(() => {
    _setRunLimitsForTesting({ timeout_ceiling_seconds: CEILING }, {});
  });

  // Restore documented defaults — `bun test` shares one process and later
  // integration files read the limits installed by `helpers/app.ts`.
  afterAll(() => {
    _setRunLimitsForTesting({}, {});
  });

  it("passes a declared timeout below the ceiling through untouched", () => {
    expect(resolveRunTimeout(60)).toEqual({
      declaredSeconds: 60,
      effectiveSeconds: 60,
      capped: false,
    });
  });

  it("treats a declaration exactly at the ceiling as uncapped", () => {
    expect(resolveRunTimeout(CEILING)).toEqual({
      declaredSeconds: CEILING,
      effectiveSeconds: CEILING,
      capped: false,
    });
  });

  it("caps a declaration above the ceiling and reports both values", () => {
    expect(resolveRunTimeout(10800)).toEqual({
      declaredSeconds: 10800,
      effectiveSeconds: CEILING,
      capped: true,
    });
  });

  it("falls back to the platform default when no timeout is declared", () => {
    expect(resolveRunTimeout(undefined)).toEqual({
      declaredSeconds: DEFAULT_RUN_TIMEOUT_SECONDS,
      effectiveSeconds: DEFAULT_RUN_TIMEOUT_SECONDS,
      capped: false,
    });
  });

  it("falls back to the default for a non-number declaration (no coercion)", () => {
    // A string timeout is an authoring bug; honouring `"10800"` would make the
    // manifest's meaning depend on its JSON type.
    for (const bad of ["10800", null, {}, true]) {
      expect(resolveRunTimeout(bad).declaredSeconds).toBe(DEFAULT_RUN_TIMEOUT_SECONDS);
    }
  });

  it("throws before init() rather than defaulting to an unbounded timeout", () => {
    _resetRunLimitsForTesting();
    expect(() => resolveRunTimeout(60)).toThrow(/not initialized/i);
  });
});

describe("resolveAgentResources", () => {
  const defaultPolicy: AgentResourcePolicy = { max_run_size: DEFAULT_RUN_SIZE };
  const generousPolicy: AgentResourcePolicy = { max_run_size: "xl" };

  it("runs an agent with no configured size at the default size", () => {
    for (const unset of [undefined, null]) {
      expect(resolveAgentResources(unset, defaultPolicy)).toEqual({
        effective: { memoryMb: 2048, cpu: 2 },
        workload: {
          memoryBytes: 2048 * 1024 * 1024,
          nanoCpus: 2_000_000_000,
        },
      });
    }
  });

  it("gives every size its memory and CPU pair", () => {
    const allocations = RUN_SIZES.map(
      (size) => resolveAgentResources(size, generousPolicy).effective,
    );
    expect(allocations).toEqual([
      { memoryMb: 1024, cpu: 1 },
      { memoryMb: 2048, cpu: 2 },
      { memoryMb: 4096, cpu: 2 },
      { memoryMb: 8192, cpu: 4 },
    ]);
  });

  it("never shrinks memory or CPU from one size to the next", () => {
    // The ceiling compares positions in RUN_SIZES, so the list must be ordered by allocation.
    const allocations = RUN_SIZES.map(
      (size) => resolveAgentResources(size, generousPolicy).effective,
    );
    for (const [i, next] of allocations.entries()) {
      if (i === 0) continue;
      const previous = allocations[i - 1]!;
      expect(next.memoryMb).toBeGreaterThan(previous.memoryMb);
      expect(next.cpu).toBeGreaterThanOrEqual(previous.cpu);
    }
  });

  it("holds a configured size under the operator ceiling", () => {
    const resolved = resolveAgentResources("xl", { max_run_size: "l" });
    expect(resolved.effective).toEqual({ memoryMb: 4096, cpu: 2 });
    expect(resolved.workload).toEqual({
      memoryBytes: 4_294_967_296,
      nanoCpus: 2_000_000_000,
    });
  });

  it("holds the default size under a ceiling below it", () => {
    const resolved = resolveAgentResources(undefined, { max_run_size: "s" });
    expect(resolved.effective).toEqual({ memoryMb: 1024, cpu: 1 });
  });

  it("keeps a size below the ceiling as configured", () => {
    expect(resolveAgentResources("s", generousPolicy).effective).toEqual({
      memoryMb: 1024,
      cpu: 1,
    });
  });

  it("also clamps CPU to a backend-specific maximum", () => {
    const resolved = resolveAgentResources("xl", generousPolicy, {
      semantics: "sizing",
      maxAgentCpu: 3,
      writableRootTmpfsPercent: 50,
    });
    expect(resolved.effective).toEqual({ memoryMb: 8192, cpu: 3 });
    expect(resolved.semantics).toBe("sizing");
    expect(resolved.writableRootTmpfsPercent).toBe(50);
    expect(resolved.workload.nanoCpus).toBe(3_000_000_000);
  });
});

describe("isRunSizeAllowed", () => {
  it("allows the ceiling and every size below it", () => {
    const policy: AgentResourcePolicy = { max_run_size: "l" };
    expect(RUN_SIZES.map((size) => isRunSizeAllowed(size, policy))).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });
});

describe("assertRunSizeAllowed", () => {
  it("passes the ceiling and refuses a size above it, naming run_size", () => {
    const policy: AgentResourcePolicy = { max_run_size: "m" };
    expect(() => assertRunSizeAllowed("m", policy)).not.toThrow();
    let refusal: unknown;
    try {
      assertRunSizeAllowed("l", policy);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ status: 400, code: "invalid_request", param: "run_size" });
  });
});

describe("describeRunSizes", () => {
  const NONE = { space: null, organization: null };

  it("lists every size, smallest first, with its allocation and the ceiling's verdict", () => {
    expect(describeRunSizes(NONE, undefined, { max_run_size: "m" })).toEqual({
      run_size: null,
      organization: { run_size: null },
      effective_size: "m",
      default_size: DEFAULT_RUN_SIZE,
      applied: false,
      sizes: [
        { size: "s", memory_mb: 1024, cpu: 1, allowed: true },
        { size: "m", memory_mb: 2048, cpu: 2, allowed: true },
        { size: "l", memory_mb: 4096, cpu: 2, allowed: false },
        { size: "xl", memory_mb: 8192, cpu: 4, allowed: false },
      ],
    });
  });

  it("reports the stored size as the effective one when the ceiling allows it", () => {
    const described = describeRunSizes({ space: "xl", organization: null }, undefined, {
      max_run_size: "xl",
    });
    expect(described.run_size).toBe("xl");
    expect(described.effective_size).toBe("xl");
  });

  it("keeps a stored size above the ceiling and reports the ceiling as effective", () => {
    const described = describeRunSizes({ space: "xl", organization: null }, undefined, {
      max_run_size: "l",
    });
    expect(described.run_size).toBe("xl");
    expect(described.effective_size).toBe("l");
  });

  it("reports the default held under a ceiling below it", () => {
    const described = describeRunSizes(NONE, undefined, { max_run_size: "s" });
    expect(described.default_size).toBe("s");
    expect(described.effective_size).toBe("s");
  });

  it("is applied only when the backend declares agent resource semantics", () => {
    expect(describeRunSizes(NONE, undefined, { max_run_size: "m" }).applied).toBe(false);
    expect(describeRunSizes(NONE, { semantics: "limits" }, { max_run_size: "m" }).applied).toBe(
      true,
    );
  });

  it("lists the CPU a run gets on a backend with a lower CPU ceiling", () => {
    const described = describeRunSizes(
      NONE,
      { semantics: "sizing", maxAgentCpu: 3 },
      { max_run_size: "xl" },
    );
    expect(described.sizes.map((s) => s.cpu)).toEqual([1, 2, 2, 3]);
  });

  it("reports the organization's size as effective when the space stores none", () => {
    const described = describeRunSizes({ space: null, organization: "s" }, undefined, {
      max_run_size: "l",
    });
    expect(described.run_size).toBeNull();
    expect(described.organization).toEqual({ run_size: "s" });
    expect(described.effective_size).toBe("s");
    expect(
      describeRunSizes({ space: "l", organization: "s" }, undefined, { max_run_size: "l" })
        .effective_size,
    ).toBe("l");
  });

  it("agrees with resolveAgentResources on the effective size", () => {
    for (const max of RUN_SIZES) {
      for (const configured of [null, ...RUN_SIZES]) {
        const described = describeRunSizes({ space: configured, organization: null }, undefined, {
          max_run_size: max,
        });
        const entry = described.sizes.find((s) => s.size === described.effective_size);
        expect({ memoryMb: entry?.memory_mb, cpu: entry?.cpu }).toEqual(
          resolveAgentResources(configured, { max_run_size: max }).effective,
        );
      }
    }
  });
});
