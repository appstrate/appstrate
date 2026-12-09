// SPDX-License-Identifier: Apache-2.0

import { AGENT_READ_META_KEYS } from "@appstrate/core/validation";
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

/** The `dev.appstrate/` namespace of `_meta` (AFPS §10): vendor extensions this platform owns. */
const APPSTRATE_META_PREFIX = "dev.appstrate/";

/**
 * A `_meta` key of the platform's own namespace that this version does not read is accepted by the
 * manifest schema like any extension, but it changes nothing: say so rather than let it look
 * honoured. Independent of which key it is, so a future retirement is covered without a new rule.
 */
function collectUnreadMetaWarnings(manifest: Record<string, unknown>): string[] {
  const meta = manifest._meta;
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return [];
  return Object.keys(meta)
    .filter((key) => key.startsWith(APPSTRATE_META_PREFIX) && !AGENT_READ_META_KEYS.includes(key))
    .map((key) => `_meta: '${key}' is not read by this version of Appstrate and has no effect.`);
}

export function collectAgentImportWarnings(manifest: unknown): string[] {
  const agent = asAgentManifest(manifest);
  if (!agent) return [];

  return [
    ...collectTimeoutWarnings(agent, getPlatformRunLimits()),
    ...collectUnreadMetaWarnings(agent),
  ];
}
