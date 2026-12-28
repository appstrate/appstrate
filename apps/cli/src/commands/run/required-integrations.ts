// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations a local run cannot use. One the agent marks `required`
 * (`integrations_configuration.<id>.required`) ends the run, with the error a run the platform
 * hosts ends with; the run goes on without any other, and says so to the person and to the agent.
 *
 * `required` is checked twice with the same rule ({@link requireIntegrations}): on what the CLI
 * never serves ({@link unsupportedIntegrations}), before a run is registered on the instance, then
 * on what did not start, before the model is asked.
 */

import { readIntegrationManifest, readIntegrationRefs } from "@appstrate/afps-runtime/resolvers";
import { UNAVAILABLE_INTEGRATION_REASONS, type Bundle } from "@appstrate/afps-runtime/bundle";
import { isToolsWildcard, parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  apiUploadToolNameFor,
  getIntegrationSourceKind,
  isConnectionOptional,
  isUnauthenticatedIntegration,
  providesWorkspace,
  resolveEffectiveToolSelection,
  selectedApiCallConfigs,
  type IntegrationManifest,
} from "@appstrate/core/integration";

/** An integration the run starts without: `reason` worded for the prompt, `detail` the cause. */
export interface UnavailableIntegration {
  id: string;
  reason: string;
  detail?: string;
}

/** Why an integration is unavailable: `reason` for the prompt, `detail` for the person. */
export type Unavailability = Omit<UnavailableIntegration, "id">;

/** The run stops: the agent requires an integration it cannot use. `hint` is for the person. */
export class RequiredIntegrationUnavailableError extends Error {
  readonly hint?: string;

  constructor({ id, reason, detail }: UnavailableIntegration) {
    // `resolve_error` only repeats that it failed to start: its cause is the reason.
    const causeOnly = reason === UNAVAILABLE_INTEGRATION_REASONS.resolve_error && detail;
    super(`Required integration '${id}' failed to start: ${causeOnly ? detail : reason}`);
    this.name = "RequiredIntegrationUnavailableError";
    if (detail && !causeOnly) this.hint = detail;
  }
}

/** Throws for the first of `unavailable` the agent of `bundle` marks `required`. */
export function requireIntegrations(
  bundle: Bundle,
  unavailable: readonly UnavailableIntegration[],
): void {
  const required = new Set(
    declaredIntegrations(bundle).flatMap((entry) => (entry.required === true ? [entry.id] : [])),
  );
  const lost = unavailable.find(({ id }) => required.has(id));
  if (lost) throw new RequiredIntegrationUnavailableError(lost);
}

/**
 * The integrations a local run gives the agent nothing of, or their `api_call` alone and not their
 * server's tools. Disjoint from what `buildRemoteMcpExtensions` reports: the servers it connects to.
 * `apiCalls`: false when the run resolves no credential (`--integrations none`), so has no `api_call`.
 */
export function unsupportedIntegrations(
  bundle: Bundle,
  { apiCalls }: { apiCalls: boolean } = { apiCalls: true },
): UnavailableIntegration[] {
  const selections = new Map(declaredIntegrations(bundle).map(({ id, tools }) => [id, tools]));
  return readIntegrationRefs(bundle).flatMap((ref) => {
    const manifest = readIntegrationManifest(bundle, ref) as IntegrationManifest | undefined;
    const why = manifest
      ? unsupported(manifest, selections.get(ref.name), apiCalls)
      : { reason: UNAVAILABLE_INTEGRATION_REASONS.not_found };
    return why ? [{ id: ref.name, ...why }] : [];
  });
}

function declaredIntegrations(bundle: Bundle) {
  const root = bundle.packages.get(bundle.root)?.manifest;
  return parseManifestIntegrations((root ?? {}) as Record<string, unknown>);
}

function unsupported(
  manifest: IntegrationManifest,
  agentSelection: readonly string[] | "*" | undefined,
  apiCalls: boolean,
): Unavailability | null {
  // Served by Pi's own tools, whatever the agent selects.
  if (providesWorkspace(manifest)) return null;
  const selection = resolveEffectiveToolSelection(agentSelection, manifest);
  if (!selection?.length) return { reason: UNAVAILABLE_INTEGRATION_REASONS.no_tools_selected };

  const apiTools = selectedApiCallConfigs(manifest, selection).flatMap(({ toolName }) => [
    toolName,
    apiUploadToolNameFor(toolName),
  ]);
  const apiCallOnly = apiCalls ? null : { reason: UNAVAILABLE_INTEGRATION_REASONS.not_active };
  const kind = getIntegrationSourceKind(manifest);
  if (kind !== "local" && kind !== "remote") {
    return apiTools.length > 0
      ? apiCallOnly
      : {
          reason: UNAVAILABLE_INTEGRATION_REASONS.resolve_error,
          detail: "it exposes none of the selected tools",
        };
  }
  const usesServer =
    isToolsWildcard(selection) || selection.some((name) => !apiTools.includes(name));
  if (!usesServer) return apiCallOnly;
  if (kind === "local") {
    return {
      reason: UNAVAILABLE_INTEGRATION_REASONS.local_server_not_runnable,
      detail: "the CLI starts no local MCP server; run the agent on the instance with --remote",
    };
  }
  if (isUnauthenticatedIntegration(manifest)) return null;
  return isConnectionOptional(manifest)
    ? {
        reason: UNAVAILABLE_INTEGRATION_REASONS.unbound,
        detail:
          "its connection is optional, and whether a call carries a connection's credential is decided on the instance; run the agent there with --remote",
      }
    : {
        reason: UNAVAILABLE_INTEGRATION_REASONS.no_delivery,
        detail:
          "the CLI connects to no MCP server that needs a credential; run the agent on the instance with --remote",
      };
}
