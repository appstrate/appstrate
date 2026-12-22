// SPDX-License-Identifier: Apache-2.0

/**
 * Platform + inline run limits.
 *
 * Two env vars, strictly validated:
 *   - PLATFORM_RUN_LIMITS — applies to every run (classic + inline)
 *   - INLINE_RUN_LIMITS   — additional caps for POST /api/runs/inline
 *
 * Defaults are generous / non-breaking for existing deployments. The Zod
 * validators below are the contract — there is no `docs/specs/` directory in
 * this repo. Invalid JSON or shape => fail-fast at boot via a thrown error
 * from {@link initRunLimits}.
 */

import { z } from "zod";
import { getEnv } from "@appstrate/env";
import type {
  SandboxResourceCapabilities,
  WorkloadResources,
} from "@appstrate/core/platform-types";
import type { RunLaunchWarningCode } from "@appstrate/core/integration";
import { RUN_SIZES, type RunSize } from "@appstrate/db/schema";
import { runnerGrants } from "./runner-grants.ts";
import { invalidRequest, type ResolutionFieldError } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import { formatZodIssues } from "../lib/zod-format.ts";

// ---------------------------------------------------------------------------
// Schemas — reject unknown keys so typos surface at boot.
// ---------------------------------------------------------------------------

const BYTES_PER_MEBIBYTE = 1024 * 1024;
const NANO_CPUS_PER_CPU = 1_000_000_000;

/**
 * The run sizes, smallest first. A size is the only resource choice a run
 * carries: memory and CPU come as a pair, so every execution backend maps the
 * same closed set (container limits, microVM sizing, a pre-built sandbox
 * template per size) instead of an open memory × CPU grid.
 */
export const runSizeSchema = z.enum(RUN_SIZES);

const RUN_SIZE_ALLOCATIONS: Readonly<Record<RunSize, AgentResourceAllocation>> = {
  s: { memoryMb: 1024, cpu: 1 },
  m: { memoryMb: 2048, cpu: 2 },
  l: { memoryMb: 4096, cpu: 2 },
  xl: { memoryMb: 8192, cpu: 4 },
};

/** The size of a run whose agent has none configured in its space, when the ceiling allows it. */
export const DEFAULT_RUN_SIZE: RunSize = "m";

const platformRunLimitsSchema = z
  .object({
    timeout_ceiling_seconds: z.number().int().positive().default(1800),
    per_org_global_rate_per_min: z.number().int().positive().default(200),
    max_concurrent_per_org: z.number().int().positive().default(50),
    max_run_size: runSizeSchema.default(DEFAULT_RUN_SIZE),
  })
  .strict();

const inlineRunLimitsSchema = z
  .object({
    rate_per_min: z.number().int().positive().default(60),
    manifest_bytes: z.number().int().positive().default(65536),
    prompt_bytes: z.number().int().positive().default(200_000),
    max_skills: z.number().int().nonnegative().default(20),
    retention_days: z.number().int().positive().default(30),
  })
  .strict();

export type PlatformRunLimits = z.infer<typeof platformRunLimitsSchema>;
export type InlineRunLimits = z.infer<typeof inlineRunLimitsSchema>;

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

let platformLimits: PlatformRunLimits | null = null;
let inlineLimits: InlineRunLimits | null = null;

/**
 * Parse + validate PLATFORM_RUN_LIMITS and INLINE_RUN_LIMITS.
 * Invalid shape throws — the caller (boot) MUST let it bubble up.
 */
export function initRunLimits(): void {
  const env = getEnv();

  const platformParsed = platformRunLimitsSchema.safeParse(env.PLATFORM_RUN_LIMITS);
  if (!platformParsed.success) {
    throw new Error(`PLATFORM_RUN_LIMITS invalid: ${formatZodIssues(platformParsed.error)}`);
  }
  platformLimits = platformParsed.data;

  const inlineParsed = inlineRunLimitsSchema.safeParse(env.INLINE_RUN_LIMITS);
  if (!inlineParsed.success) {
    throw new Error(`INLINE_RUN_LIMITS invalid: ${formatZodIssues(inlineParsed.error)}`);
  }
  inlineLimits = inlineParsed.data;

  logger.info("Run limits loaded", {
    platform: platformLimits,
    inline: inlineLimits,
  });
}

export function getPlatformRunLimits(): PlatformRunLimits {
  if (!platformLimits) {
    throw new Error("Run limits not initialized. Call initRunLimits() at boot.");
  }
  return platformLimits;
}

export function getInlineRunLimits(): InlineRunLimits {
  if (!inlineLimits) {
    throw new Error("Run limits not initialized. Call initRunLimits() at boot.");
  }
  return inlineLimits;
}

// ---------------------------------------------------------------------------
// Timeout resolution
// ---------------------------------------------------------------------------

/**
 * Timeout applied when an agent manifest declares none. AFPS leaves `timeout`
 * optional, so every read path needs the same fallback — keeping it here, next
 * to the ceiling that clamps it, stops the two drifting apart.
 */
export const DEFAULT_RUN_TIMEOUT_SECONDS = 300;

interface ResolvedRunTimeout {
  /** What the manifest asked for (or {@link DEFAULT_RUN_TIMEOUT_SECONDS}). */
  declaredSeconds: number;
  /** What the run actually gets — `declaredSeconds` clamped to the ceiling. */
  effectiveSeconds: number;
  /** `true` when the ceiling won, i.e. the declared value is unreachable. */
  capped: boolean;
}

export type RunTimeoutPolicy = Pick<PlatformRunLimits, "timeout_ceiling_seconds">;

/**
 * Resolve a manifest's declared `timeout` against the platform ceiling.
 *
 * Single source for a rule that has three consumers with three different
 * reactions: the run preflight (clamps the manifest before the prompt is built
 * and before `beforeUsage` quotes it), the import route (warns the author), and
 * the agent detail DTO (shows the author what a run will really get). Inlining
 * `Math.min` at each of them is exactly how the three would drift.
 *
 * Takes the declared VALUE rather than the manifest: all three callers already
 * hold the manifest and a property read is cheaper than a union parameter that
 * has to re-narrow an `unknown` object at every call.
 *
 * Non-number declarations (absent, `null`, `"600"`) fall back to the default —
 * the same narrowing the preflight has always applied, deliberately NOT a
 * coercion: a string timeout is an authoring bug, and silently honouring it
 * would make the manifest's meaning depend on its JSON type.
 *
 * Throws when run limits are not initialized (see {@link getPlatformRunLimits}) —
 * unless the caller supplies an already-resolved policy. A missing
 * `initRunLimits()` is a boot-ordering bug, not a condition to paper over with
 * an unbounded default.
 */
export function resolveRunTimeout(
  declaredTimeout: unknown,
  policy: RunTimeoutPolicy = getPlatformRunLimits(),
): ResolvedRunTimeout {
  const ceiling = policy.timeout_ceiling_seconds;
  const declaredSeconds =
    typeof declaredTimeout === "number" ? declaredTimeout : DEFAULT_RUN_TIMEOUT_SECONDS;
  return {
    declaredSeconds,
    effectiveSeconds: Math.min(declaredSeconds, ceiling),
    capped: declaredSeconds > ceiling,
  };
}

const TIMEOUT_CAPPED: RunLaunchWarningCode = "timeout_capped";

/** The launch warning of a run whose agent asks for more time than the deployment allows. */
export function timeoutLaunchWarnings(manifest: { timeout?: unknown }): ResolutionFieldError[] {
  const { declaredSeconds, effectiveSeconds, capped } = resolveRunTimeout(manifest.timeout);
  if (!capped) return [];
  return [
    {
      field: "timeout",
      code: TIMEOUT_CAPPED,
      message: `The agent's timeout (${declaredSeconds} s) is above this deployment's ceiling: the run ends after ${effectiveSeconds} s at the latest.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Agent resource resolution
// ---------------------------------------------------------------------------

export interface AgentResourceAllocation {
  readonly memoryMb: number;
  readonly cpu: number;
}

export interface ResolvedAgentResources {
  /** The size's allocation, its CPU held under the backend's own ceiling. */
  readonly effective: AgentResourceAllocation;
  readonly semantics?: SandboxResourceCapabilities["semantics"];
  readonly writableRootTmpfsPercent?: number;
  readonly workload: WorkloadResources;
}

export type AgentResourcePolicy = Pick<PlatformRunLimits, "max_run_size">;

/** Whether `size` is within the operator ceiling. */
export function isRunSizeAllowed(size: RunSize, policy: AgentResourcePolicy): boolean {
  return RUN_SIZES.indexOf(size) <= RUN_SIZES.indexOf(policy.max_run_size);
}

/** Refuse a size above the operator ceiling with a 400 naming `run_size`. */
export function assertRunSizeAllowed(
  size: RunSize,
  policy: AgentResourcePolicy = getPlatformRunLimits(),
): void {
  if (!isRunSizeAllowed(size, policy)) {
    throw invalidRequest(
      `Run size '${size}' is above this instance's largest allowed size '${policy.max_run_size}'`,
      "run_size",
    );
  }
}

/** What a run of `size` gets on this backend: the size's pair, its CPU held under the backend's own ceiling. */
function runSizeAllocation(
  size: RunSize,
  backendCapabilities: SandboxResourceCapabilities | undefined,
): AgentResourceAllocation {
  const { memoryMb, cpu } = RUN_SIZE_ALLOCATIONS[size];
  return {
    memoryMb,
    cpu: Math.min(cpu, backendCapabilities?.maxCpu ?? Number.POSITIVE_INFINITY),
  };
}

/** The size a run gets: the configured one (or the default), held under the ceiling. */
export function effectiveRunSize(
  configuredSize: RunSize | null | undefined,
  policy: AgentResourcePolicy = getPlatformRunLimits(),
): RunSize {
  const configured = configuredSize ?? DEFAULT_RUN_SIZE;
  return isRunSizeAllowed(configured, policy) ? configured : policy.max_run_size;
}

export interface RunSizeSettings {
  readonly default_size: RunSize;
  readonly applied: boolean;
  /** Whether a run of the agent has a machine to size ({@link runIsSized}). */
  readonly sandboxed: boolean;
  readonly sizes: readonly {
    readonly size: RunSize;
    readonly memory_mb: number;
    readonly cpu: number;
    readonly allowed: boolean;
    /** What a run configured at this size gets: itself, or the largest size the ceiling allows. */
    readonly held_size: RunSize;
  }[];
}

/**
 * Whether a run of an agent declaring these integrations (id → manifest) gets a machine to size:
 * one of them is granted a sized runner ({@link runnerGrants}: a system package whose manifest
 * declares `_meta["dev.appstrate/runner"].sized`). A run without one has its loop in the platform
 * process and its other runners unsized, which no size applies to.
 */
export function runIsSized(manifests: Iterable<readonly [string, unknown]>): boolean {
  for (const [id, manifest] of manifests) if (runnerGrants(id, manifest).sized) return true;
  return false;
}

/**
 * What a run gets of none, whether a run of the agent is sized at all (the backend applies sizes
 * and the run has a machine, {@link runIsSized}), and every size of the catalogue with its
 * allocation and whether the operator ceiling allows it. The size in force is the resource's
 * `in_force` (`scalarsInForce`).
 */
export function describeRunSizes(
  backendCapabilities: SandboxResourceCapabilities | undefined,
  policy: AgentResourcePolicy = getPlatformRunLimits(),
  sized = true,
): RunSizeSettings {
  return {
    default_size: effectiveRunSize(null, policy),
    applied: backendCapabilities !== undefined && sized,
    sandboxed: sized,
    sizes: RUN_SIZES.map((size) => {
      const { memoryMb, cpu } = runSizeAllocation(size, backendCapabilities);
      return {
        size,
        memory_mb: memoryMb,
        cpu,
        allowed: isRunSizeAllowed(size, policy),
        held_size: effectiveRunSize(size, policy),
      };
    }),
  };
}

/**
 * Resolve the size configured for an agent against the operator ceiling and
 * the backend's capabilities.
 *
 * The returned `workload` is the only byte/nanoCPU conversion and is carried
 * unchanged on the run plan to the sandbox backend.
 */
export function resolveAgentResources(
  configuredSize: RunSize | null | undefined,
  policy: AgentResourcePolicy,
  backendCapabilities?: SandboxResourceCapabilities,
): ResolvedAgentResources {
  const effective = runSizeAllocation(
    effectiveRunSize(configuredSize, policy),
    backendCapabilities,
  );

  return {
    effective,
    ...(backendCapabilities ? { semantics: backendCapabilities.semantics } : {}),
    ...(backendCapabilities?.writableRootTmpfsPercent !== undefined
      ? { writableRootTmpfsPercent: backendCapabilities.writableRootTmpfsPercent }
      : {}),
    workload: {
      memoryBytes: effective.memoryMb * BYTES_PER_MEBIBYTE,
      nanoCpus: effective.cpu * NANO_CPUS_PER_CPU,
    },
  };
}

/** Test-only: reset the cache so successive tests can install their own limits. */
export function _resetRunLimitsForTesting(): void {
  platformLimits = null;
  inlineLimits = null;
}

/** Test-only: override with concrete values without going through env. */
export function _setRunLimitsForTesting(
  platform?: Partial<PlatformRunLimits>,
  inline?: Partial<InlineRunLimits>,
): void {
  platformLimits = platformRunLimitsSchema.parse({ ...platform });
  inlineLimits = inlineRunLimitsSchema.parse({ ...inline });
}
