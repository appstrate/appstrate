// SPDX-License-Identifier: Apache-2.0

/** The integration versions a run is pinned to: read ahead of it, then frozen at its launch. */

import type { DbOrTx } from "../lib/db-helpers.ts";
import { assertDependencyOverrideKeysDeclared } from "../lib/launch-schemas.ts";
import type { LoadedPackage } from "../types/index.ts";
import {
  assertIntegrationVersionsResolved,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import { toBundleApiError } from "./run-launcher/bundle-error-mapping.ts";

/**
 * The manifest memo seeded with the pinned integration manifests. A pin that resolves to nothing is
 * left unseeded, where {@link freezeRunSpawnDependencies} refuses it: see `resolveRunPreflight`.
 */
export async function seedPinnedIntegrationManifests(params: {
  agent: Pick<LoadedPackage, "manifest">;
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
  manifestCache?: IntegrationManifestCache;
  executor?: DbOrTx;
}): Promise<IntegrationManifestCache> {
  const manifestCache: IntegrationManifestCache = params.manifestCache ?? new Map();
  await resolveRunIntegrationVersions({
    agentManifest: params.agent.manifest as Record<string, unknown>,
    orgId: params.orgId,
    dependencyOverrides: params.dependencyOverrides,
    manifestCache,
    executor: params.executor,
  });
  return manifestCache;
}

/**
 * Validate `dependency_overrides` keys and freeze every declared integration's
 * manifest version against PUBLISHED versions honoring its pin (+ overrides).
 *
 * The single point the integration pin is enforced for a run, shared by EVERY
 * origin — platform (`prepareAndExecuteRun`), scheduled (same), and remote
 * (`run-creation.createRun`). Shared, because an origin that does not freeze
 * versions serves the mutable draft on the credential path.
 *
 *   - Rejects an override KEY that names no declared skill/integration with a
 *     400 (the "fails silently on the key axis" trap the value gate can't see).
 *     Every HTTP launch surface has already made that refusal, BEFORE its own
 *     draft-authority gate, so this restates it for the one caller that arrives
 *     with no request behind it: the scheduler's fire.
 *   - Seeds the shared `manifestCache` (when given) so every kickoff reader
 *     threading it honors the pin with no per-caller change.
 *   - Throws a structured `dependency_unresolved` (422) on an unsatisfiable /
 *     never-published pin — never a silent draft fallback.
 *
 * Returns the frozen `{ version, source }` map to persist on
 * `runs.resolved_integration_versions`.
 */
export async function freezeRunSpawnDependencies(params: {
  agent: Pick<LoadedPackage, "manifest">;
  /**
   * The run's org — required tenant boundary for published-version
   * resolution (defense in depth against a cross-tenant reference).
   */
  orgId: string;
  dependencyOverrides?: Record<string, string> | null;
  manifestCache?: IntegrationManifestCache;
}): Promise<ResolvedIntegrationVersionMap> {
  // The same refusal the HTTP surfaces already made, restated for the callers
  // that reach here without one: the scheduler's fire, which runs with no
  // request. Idempotent by construction — a key this rejects never made it
  // past a launch route.
  assertDependencyOverrideKeysDeclared(
    params.agent.manifest as Record<string, unknown>,
    params.dependencyOverrides,
  );

  const resolved = await resolveRunIntegrationVersions({
    agentManifest: params.agent.manifest as Record<string, unknown>,
    orgId: params.orgId,
    dependencyOverrides: params.dependencyOverrides ?? null,
    manifestCache: params.manifestCache,
  });
  return requireResolvedVersions(resolved);
}

/**
 * The frozen map, or the structured `dependency_unresolved` (422). Mapped here rather than by each
 * caller: they call this outside the try that maps bundle-layer errors, and an unmapped BundleError
 * is a 500.
 */
export function requireResolvedVersions(
  resolved: Parameters<typeof assertIntegrationVersionsResolved>[0],
): ResolvedIntegrationVersionMap {
  try {
    return assertIntegrationVersionsResolved(resolved);
  } catch (err) {
    throw toBundleApiError(err) ?? err;
  }
}
