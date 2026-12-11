// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The operator knobs a sandbox's sidecar reads, and the one reader every sandbox backend builds
 * the sidecar's env from. In `@appstrate/runner-pi` rather than `@appstrate/core`: it reads
 * `process.env` and logs, where core's `sidecar-types` is the published wire contract; and the
 * firecracker daemon, which also builds a sidecar's env, already depends on this package.
 */

import { createLogger } from "@appstrate/core/logger";

/**
 * Operator-tunable env vars the platform forwards from its own `process.env` into a
 * sandbox's sidecar, each one read inside the sidecar process. A sandbox backend builds the
 * sidecar's env from `pickOperatorSidecarEnv()` alone rather than inheriting the platform's,
 * so a key missing here is silently ignored there. Defaults live in `sandbox/sidecar/`.
 */
export const SIDECAR_OPERATOR_ENV_KEYS = [
  "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
  // Runner image refs per `source.server.type`. Absent keys fall back to bare `:latest`
  // (local dev); production sets versioned GHCR refs.
  "RUNNER_IMAGE_NODE",
  "RUNNER_IMAGE_BUN",
  "RUNNER_IMAGE_PYTHON",
  "RUNNER_IMAGE_UV",
  "RUNNER_IMAGE_BINARY",
  // Per-call MCP tool timeout of the sidecar's integration clients. Absent → the MCP
  // SDK default.
  "APPSTRATE_MCP_TOOL_TIMEOUT_MS",
  "LOG_LEVEL",
  "SIDECAR_INLINE_TOOL_OUTPUT_TOKENS",
  "SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS",
] as const;

export type SidecarOperatorEnvKey = (typeof SIDECAR_OPERATOR_ENV_KEYS)[number];

// Core pino logger read straight from LOG_LEVEL: this module is in the firecracker
// daemon's dependency closure and must not drag in the platform logger's schema.
const logger = createLogger(process.env.LOG_LEVEL ?? "info");

/** The operator keys the sidecar parses as a positive integer, throwing on anything else. */
const NUMERIC_SIDECAR_ENV_KEYS = new Set<SidecarOperatorEnvKey>([
  "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
  "SIDECAR_INLINE_TOOL_OUTPUT_TOKENS",
  "SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS",
]);

/**
 * What `readPositiveIntEnv` (`sandbox/sidecar/helpers.ts`) requires before it
 * returns instead of throwing, minus the per-key ceiling — no stricter, no looser.
 */
function isPositiveIntegerEnvValue(value: string): boolean {
  const parsed = Number(value);
  return Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0;
}

/**
 * Read the operator-tunable env vars from the host's `process.env` into a record
 * to spread into a sidecar's env; empty and undefined values are omitted.
 *
 * Omitting MALFORMED numeric values is load-bearing: the sidecar parses each of the
 * {@link NUMERIC_SIDECAR_ENV_KEYS} with `readPositiveIntEnv` (`sandbox/sidecar/helpers.ts`),
 * which THROWS at module scope on the boot path, inside no `try`. One stale `=0` reaching
 * the sidecar would kill the sidecar process and fail every run; dropping it here keeps runs
 * alive on the compiled default. Not the whole check: a value passing here can still exceed
 * `ABSOLUTE_BODY_CEILING` and throw in the sidecar.
 */
export function pickOperatorSidecarEnv(
  keys: readonly SidecarOperatorEnvKey[] = SIDECAR_OPERATOR_ENV_KEYS,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value === undefined || value === "") continue;
    if (NUMERIC_SIDECAR_ENV_KEYS.has(key) && !isPositiveIntegerEnvValue(value)) {
      logger.warn(
        "operator env var is not a positive integer — not forwarding it to the sidecar, " +
          "which will use its compiled default",
        { key, value },
      );
      continue;
    }
    out[key] = value;
  }
  return out;
}
