// SPDX-License-Identifier: Apache-2.0

import { getPlatformRunLimits, resolveRunTimeout, type RunTimeoutPolicy } from "./run-limits.ts";

/**
 * Import-time warnings for `agent` manifests that declare something the
 * platform will silently narrow at run time.
 *
 * Sibling of `integration-import-warnings.ts` (same non-blocking `warnings`
 * channel on the import 201).
 *
 * Deliberately warnings, never rejections: deployment-specific ceilings do not
 * make an otherwise portable package invalid.
 */
function asAgentManifest(manifest: unknown): Record<string, unknown> | undefined {
  if (typeof manifest !== "object" || manifest === null) return undefined;
  const m = manifest as Record<string, unknown>;
  return m.type === "agent" ? m : undefined;
}

function collectTimeoutWarnings(
  manifest: Record<string, unknown>,
  policy: RunTimeoutPolicy,
): string[] {
  const { declaredSeconds, effectiveSeconds, capped } = resolveRunTimeout(manifest.timeout, policy);
  if (!capped) return [];

  return [
    `timeout: declared ${declaredSeconds}s exceeds this deployment's ceiling — runs will be capped at ${effectiveSeconds}s.`,
  ];
}

export function collectAgentImportWarnings(manifest: unknown): string[] {
  const agent = asAgentManifest(manifest);
  if (!agent) return [];

  return collectTimeoutWarnings(agent, getPlatformRunLimits());
}
