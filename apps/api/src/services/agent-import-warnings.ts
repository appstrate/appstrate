// SPDX-License-Identifier: Apache-2.0

import { findUnknownInteractionMembers } from "@appstrate/core/agent-message";
import { AGENT_READ_META_KEYS } from "@appstrate/core/validation";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { PLATFORM_INTEGRATION_ID, selectsPlatformLog } from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { getPlatformRunLimits, resolveRunTimeout, type RunTimeoutPolicy } from "./run-limits.ts";

/**
 * Warnings for `agent` manifests that declare something the platform will
 * silently narrow at run time, or leave out something a run is silently
 * poorer without.
 *
 * Sibling of `integration-import-warnings.ts` (same non-blocking `warnings`
 * channel on the import 201). Create and update answer the bare resource
 * (#657), so they carry none: their operation descriptions state the rules.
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
 * A `_meta` key of the platform's own namespace, or a member of the interaction extension, that
 * this version does not read is kept like any extension, but it changes nothing: say so rather than
 * let it look honoured. Independent of which key it is, so a future retirement is covered without a
 * new rule.
 */
function collectUnreadMetaWarnings(manifest: Record<string, unknown>): string[] {
  const keys = Object.keys(asRecord(manifest._meta)).filter(
    (key) => key.startsWith(APPSTRATE_META_PREFIX) && !AGENT_READ_META_KEYS.includes(key),
  );
  const members = findUnknownInteractionMembers(manifest).map(({ path }) =>
    path.slice(1).join("."),
  );
  return [...keys, ...members].map(
    (name) => `_meta: '${name}' is not read by this version of Appstrate and has no effect.`,
  );
}

/**
 * An agent selects no runtime tool unless it says so: one that does not reach `log` cannot write
 * its own progress entries, a prompt asking it to log notwithstanding. The run's journal still
 * records its messages and tool calls.
 */
function collectProgressLogWarnings(manifest: Record<string, unknown>): string[] {
  if (selectsPlatformLog(parseManifestIntegrations(manifest))) return [];
  return [
    `integrations_configuration: the agent does not select the \`log\` tool of ${PLATFORM_INTEGRATION_ID}, ` +
      "so it cannot write its own progress entries; the journal of its runs shows only its messages and " +
      "tool calls. Declare the integration and select `log` to let the user follow a run.",
  ];
}

export function collectAgentImportWarnings(manifest: unknown): string[] {
  const agent = asAgentManifest(manifest);
  if (!agent) return [];

  return [
    ...collectTimeoutWarnings(agent, getPlatformRunLimits()),
    ...collectUnreadMetaWarnings(agent),
    ...collectProgressLogWarnings(agent),
  ];
}
