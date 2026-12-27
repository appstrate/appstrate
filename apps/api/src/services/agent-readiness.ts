// SPDX-License-Identifier: Apache-2.0

/**
 * Centralized agent readiness validation — ensures an agent is properly configured
 * before a run. Called from all run paths (manual, scheduled).
 */

import type { LoadedPackage } from "../types/index.ts";
import {
  missingIntegrationConnection,
  resolveConnectionsForRun,
  translateResolutionError,
  type LaunchOverrides,
} from "./integration-connection-resolver.ts";
import {
  fetchIntegrationManifest,
  type IntegrationManifestCache,
  type IntegrationManifestLoadFailure,
} from "./integration-service.ts";
import { resolveDeclaredSkills } from "./package-catalog.ts";
import { isPromptEmpty } from "@appstrate/core/validation";
import type {
  ConnectionResolutionError,
  ConnectionResolutionResult,
} from "@appstrate/core/integration";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { ApiError, type ResolutionFieldError, type ValidationFieldError } from "../lib/errors.ts";
import type { Actor } from "../lib/actor.ts";
import type { ConnectOfferPolicy } from "../lib/connect-offer-policy.ts";
import { attachConnectOffers } from "./connect/preflight-connect-offer.ts";
import { emitEvent } from "../lib/modules/module-loader.ts";
import type { LaunchSpacesLookup } from "../lib/launch-spaces.ts";

interface AgentReadinessParams {
  agent: LoadedPackage;
  orgId: string;
  spaceId: string;
  /** Actor whose integration connections we validate. */
  actor: Actor;
  /** Launch override picks, so readiness honours a disambiguation instead of re-firing must_choose. */
  launchOverrides?: LaunchOverrides | null;
  /** The resolver's `noFallback`. */
  noFallback?: boolean;
  noServeWithoutConnection?: boolean;
  /** The resolver's `activating`. */
  activating?: ReadonlySet<string>;
  /**
   * Per-call-graph memo for integration manifest fetches. The run kickoff
   * path threads one Map so this readiness pass, the resolver snapshot pass,
   * and the spawn resolver dedupe the SELECT + Zod parse per integration.
   */
  manifestCache?: IntegrationManifestCache;
}

/** What only the throwing wrapper reads: its 409 names the version and may carry connect links. */
interface ValidateAgentReadinessParams extends AgentReadinessParams {
  /** `runs.version_ref` of `agent` — the 409's `version_ref`. */
  versionRef: string;
  /**
   * Opt-in relay for the run-kickoff connect link — see
   * `RUN_CONNECT_OFFERS_HEADER` (`@appstrate/core/start-run-client`).
   */
  connectOffers?: ConnectOfferPolicy | null;
  /** A request's launch: its 409 names, as `active_in_spaces`, where it would pass activation. */
  launchSpaces?: LaunchSpacesLookup;
}

/**
 * Map an {@link IntegrationManifestLoadFailure} to a structured readiness
 * error. The `integrations.` field prefix routes it into the 409 envelope
 * in `validateAgentReadiness` (request runs) and into `failSchedule`
 * (scheduled runs), so a declared-but-unspawnable integration produces a
 * visible failed run instead of a silent success.
 */
function manifestFailureError(
  integrationId: string,
  failure: IntegrationManifestLoadFailure,
): ValidationFieldError {
  const field = `integrations.${integrationId}`;
  switch (failure.kind) {
    case "not_found":
      return {
        field,
        code: "integration_not_found",
        title: "Integration Not Found",
        message: `Integration '${integrationId}' is declared by the agent but no such package exists.`,
      };
    case "not_integration":
      return {
        field,
        code: "integration_wrong_type",
        title: "Invalid Integration",
        message: `Package '${integrationId}' is declared as an integration but is a '${failure.actualType}'.`,
      };
    case "invalid_manifest":
      return {
        field,
        code: "integration_invalid_manifest",
        title: "Invalid Integration Manifest",
        // The schema issues are APPENDED, not summarised away. This message is
        // server-authored prose the SPA renders verbatim (the row header in
        // `missing-connections-modal.tsx`), so it is the only place a user ever
        // sees WHICH manifest field is wrong; bare, it names a verdict and no
        // fact (see `IntegrationManifestLoadFailure.invalid_manifest`).
        message: `Integration '${integrationId}' has an invalid manifest and cannot be loaded: ${failure.issues}`,
      };
  }
}

/**
 * What a run finds of the integrations its manifest declares: those whose package cannot be loaded
 * (the spawn would silently skip a broken package, and the cascade ignores it), then the cascade.
 */
export async function resolveIntegrationReadiness(
  input: Parameters<typeof resolveConnectionsForRun>[0],
): Promise<{ unloadable: ValidationFieldError[]; resolution: ConnectionResolutionResult }> {
  const loaded = await Promise.all(
    parseManifestIntegrations(input.agentManifest).map(async ({ id }) => ({
      id,
      result: await fetchIntegrationManifest(id, input.manifestCache),
    })),
  );
  return {
    unloadable: loaded.flatMap(({ id, result }) =>
      result.ok ? [] : [manifestFailureError(id, result.failure)],
    ),
    resolution: await resolveConnectionsForRun(input),
  };
}

/** Every readiness error and warning (non-throwing); `validateAgentReadiness` delegates to this. */
export async function collectAgentReadiness(params: AgentReadinessParams): Promise<{
  errors: ValidationFieldError[];
  resolutionErrors: ConnectionResolutionError[];
  /** The cascade's connection sets (`ConnectionResolutionResult.resolved`). */
  resolved: ConnectionResolutionResult["resolved"];
  warnings: ResolutionFieldError[];
}> {
  const { agent, orgId, spaceId, actor, launchOverrides } = params;
  const { manifest } = agent;
  const errors: ValidationFieldError[] = [];

  if (isPromptEmpty(agent.prompt)) {
    errors.push({
      field: "prompt",
      code: "empty_prompt",
      title: "Empty Prompt",
      message: "Agent prompt is empty",
    });
  }

  // Projected from the manifest this call is about — a draft or a published
  // snapshot — never off the package object, so the declared skills and the
  // resolved closure always describe the same definition. The catalog
  // query is skipped entirely when no skill is declared.
  //
  // Judged against what the DECLARING agent can reach — its home space, or
  // this space when it has none (`resolveDeclaredSkills`, RBAC spec §6.9).
  // ACTIVATION is deliberately not the question: a declared skill is carried
  // into the bundle by the agent that declares it, not offered by the launching
  // space, so a skill switched off here still runs. PLACEMENT is, and it is the
  // gate that matters — this loop is what stops the run, and `RunPackageCatalog`
  // downstream resolves the closure on `org_id` alone, so a skill reported
  // resolved here has its bytes assembled into the bundle with nothing else
  // asking.
  //
  // The message does NOT distinguish "not published" from "published somewhere
  // you cannot reach": naming the difference would make this an existence
  // oracle over every package the organization owns, which is the same reason
  // an unreachable id is a 404 and not a 403 on the package routes.
  const declaredSkills = await resolveDeclaredSkills(manifest, orgId, {
    packageId: agent.id,
    spaceId,
  });
  for (const skill of declaredSkills) {
    if (skill.resolved) continue;
    errors.push({
      field: `dependencies.skills.${skill.id}`,
      code: "missing_skill",
      title: "Missing Skill",
      message: `Required skill '${skill.id}' is not available to this agent — publish it, or share it with the agent's home space`,
    });
  }

  const { unloadable, resolution } = await resolveIntegrationReadiness({
    agentManifest: manifest as Record<string, unknown>,
    packageId: agent.id,
    actor,
    scope: { orgId, spaceId },
    ...(launchOverrides ? { launchOverrides } : {}),
    noFallback: params.noFallback,
    noServeWithoutConnection: params.noServeWithoutConnection,
    activating: params.activating,
    ...(params.manifestCache ? { manifestCache: params.manifestCache } : {}),
  });
  errors.push(...unloadable, ...resolution.errors.map(translateResolutionError));

  return {
    errors,
    resolutionErrors: resolution.errors,
    resolved: resolution.resolved,
    warnings: resolution.warnings.map(translateResolutionError),
  };
}

/**
 * Throws `collectAgentReadiness`'s first error (its code and title on the field entry), else
 * returns the launch `warnings`, with connect links under the same opt-in as the 409's.
 */
export async function validateAgentReadiness(
  params: ValidateAgentReadinessParams,
): Promise<ResolutionFieldError[]> {
  const { errors, resolutionErrors, warnings } = await collectAgentReadiness(params);
  if (errors.length === 0) return withConnectOffers(params, warnings);

  // Integration errors get their own 409 envelope with every integration
  // failure populated on `errors[]` so the dashboard's MissingConnections
  // modal can render the full list in one round trip.
  const integrationErrors = errors.filter((e) => e.field.startsWith("integrations."));
  if (integrationErrors.length > 0) {
    throw await withActiveInSpaces(
      params,
      resolutionErrors,
      await refuseMissingConnections({ ...params, packageId: params.agent.id }, integrationErrors),
    );
  }

  const first = errors[0]!;
  throw new ApiError({
    status: 400,
    code: first.code,
    title: first.title ?? first.code,
    detail: first.message,
  });
}

/** The 409 of a launch refused on `items`, told to the modules and carrying the links that clear them. */
export async function refuseMissingConnections(
  launch: ConnectOffersParams & { packageId: string; versionRef: string },
  items: ResolutionFieldError[],
): Promise<ApiError> {
  // Fire-and-forget — modules opting in (e.g. webhooks) get a structured
  // notification before the refusal.
  void emitEvent("onRunConnectionMissing", {
    orgId: launch.orgId,
    spaceId: launch.spaceId,
    packageId: launch.packageId,
    actor: { type: launch.actor.type, id: launch.actor.id },
    errors: items.map((e) => ({
      field: e.field,
      code: e.code,
      message: e.message,
      ...(e.title ? { title: e.title } : {}),
    })),
  });
  // Mint the connect links LAST — strictly after the webhook projection
  // above, which must never carry a bearer capability off-platform.
  return missingIntegrationConnection(await withConnectOffers(launch, items), launch.versionRef);
}

type ConnectOffersParams = Pick<
  ValidateAgentReadinessParams,
  "orgId" | "spaceId" | "actor" | "connectOffers" | "manifestCache"
>;

/** Connect links on `items`, only for a caller that opted in and holds `integrations:connect`. */
async function withConnectOffers(
  params: ConnectOffersParams,
  items: ResolutionFieldError[],
): Promise<ResolutionFieldError[]> {
  if (!params.connectOffers || items.length === 0) return items;
  return attachConnectOffers({
    errors: items,
    scope: { orgId: params.orgId, spaceId: params.spaceId },
    actor: params.actor,
    policy: params.connectOffers,
    ...(params.manifestCache ? { manifestCache: params.manifestCache } : {}),
  });
}

/**
 * The 409 with `active_in_spaces` when it refuses an `integration_not_active`: the caller's other
 * spaces where this launch passes both activation checks (`LaunchSpacesLookup`).
 */
async function withActiveInSpaces(
  params: ValidateAgentReadinessParams,
  resolutionErrors: readonly ConnectionResolutionError[],
  error: ApiError,
): Promise<ApiError> {
  if (!params.launchSpaces) return error;
  if (!resolutionErrors.some((e) => e.code === "integration_not_active")) return error;
  const activeInSpaces = await params.launchSpaces({
    packageId: params.agent.id,
    manifest: params.agent.manifest as Record<string, unknown>,
    ...(params.manifestCache ? { manifestCache: params.manifestCache } : {}),
  });
  return error.with({ extensions: { ...error.extensions, active_in_spaces: activeInSpaces } });
}
