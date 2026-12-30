// SPDX-License-Identifier: Apache-2.0

/**
 * Integration connection resolver — the single source of truth for which SET of connections a
 * run binds to each integration.
 *
 * GOVERNED — by the admin pin (`integration_pins`, user_id IS NULL, per agent), else an enforced
 * default in force (`defaults-in-force.ts`, every agent of the space) — the run binds
 * `floor ∪ selection`: that set whole, in its order, then the selection's other ids, deduped. The
 * selection is the launch override (the run body's or the schedule row's `connection_overrides`),
 * else the member pin when additions are open ({@link additionsOpen}); additions come from the
 * actor's accessible rows. A selection never removes: one naming only floor ids, or `[]`, adds
 * nothing; one naming an id outside a closed floor is `override_outranked`. A union past
 * {@link MAX_CONNECTIONS_PER_INTEGRATION} is `connection_set_too_large`, never truncated. Each bound
 * row carries the source of the layer that named it. The credential proxy outside a run picks
 * rather than binds (`selectAccessibleConnection`, `integration-connections.ts`).
 *
 * UNGOVERNED, the cascade, highest precedence first: launch override, member pin
 * (`integration_pins`, user_id = actor), soft default, then the fallback — the actor's ONE
 * own usable connection on an auth serving the selection; several (one too under `noFallback`)
 * → `must_choose_connection`; none → as below.
 *
 * Every named set binds whole or fails loudly on the layer that named the failing row, never
 * falling through. A shared connection is never bound implicitly. A `must_choose_connection` item
 * lists every serving connection, least privilege first. A layer with no row or key is absent;
 * `[]` wins and binds none, as an empty floor does with no addition. With nothing to bind (or
 * switched off in the space, or on a transport the run cannot open), a `required` integration is an error, any other binds none with a
 * warning carrying the same code — `integration_unbound` (an empty set) aside — unless it is
 * served without a credential (`servedWithoutConnection`). Equal labels in a
 * bound set (two owners') get ` (n)` in set order: the snapshot and the sidecar read the same names.
 * Where the integration refuses broader connections, a bound row granting more than the agent asks
 * fails like any unhealthy one ({@link excessScopesOf}).
 * A tool blocked in the space asks no connection for its scopes; unblocked, a row short of them
 * answers `insufficient_scopes`, whose remedy widens or replaces it.
 * `resolveConnections()` is pure; `resolveConnectionsForRun()` loads its inputs.
 */

import { dedupeLabel } from "@appstrate/core/dedupe-label";
import { db } from "@appstrate/db/client";
import type {
  IntegrationConnectionRow as ConnectionRow,
  IntegrationPinRow as PinRow,
} from "@appstrate/db/schema";
import {
  isToolsWildcard,
  parseManifestIntegrations,
  type ManifestIntegrationEntry,
} from "@appstrate/core/dependencies";
import {
  displayAccountId,
  resolveEffectiveToolSelection,
  expandScopesGranted,
  getIntegrationSourceKind,
  getRemoteSource,
  missingScopesForConnection,
  partitionScopesByAuthCatalog,
  scopesNotCovered,
  requiredScopesForAgent,
  authRequiredScopes,
  manifestAuthKeySet,
  manifestHasRequiredAuth,
  isUnauthenticatedIntegration,
  isConnectionOptional,
  isIdentityScope,
  judgesExtraScopes,
  CONNECT_FLOW_CODES,
  CONNECTION_SCOPE_FITS,
  MAX_CONNECTIONS_PER_INTEGRATION,
  type ConnectionScopeFit,
  type InsufficientScopesRemedy,
  type IntegrationManifest,
  type ConnectionCandidate,
  type ConnectionOverrides,
  type ConnectionResolutionError,
  type ConnectionResolutionResult,
  type ConnectionResolutionSource,
  type ConnectionResolutionWarning,
  type ConnectionResolutionWarningCode,
  type GovernanceLevel,
  type ResolvedConnection,
  type ResolvedConnectionMap,
  type RunIntegrationUnbound,
} from "@appstrate/core/integration";
import type { RunIntegrationUnboundWire } from "@appstrate/shared-types";
import { ApiError, type ResolutionFieldError, type ValidationFieldError } from "../lib/errors.ts";
import { actorFromIds, actorOwns, type Actor } from "../lib/actor.ts";
import { CONNECTION_LABEL_MAX } from "../lib/connection-label.ts";
import type { SpaceScope } from "../lib/scope.ts";
import {
  fetchIntegrationManifest,
  seedIntegrationManifests,
  activationManifestCaches,
  type IntegrationManifestCache,
} from "./integration-service.ts";
import {
  authKeyOnUnauthenticatedIntegration,
  authKeysServingSelection,
  authKeyServingNoSelectedTool,
  syntheticToolNames,
} from "./integration-manifest-helpers.ts";
import { listSpaceDefaultsForResolver } from "./space-integration-defaults-service.ts";
import { broaderConnectionsRefused } from "./package-settings.ts";
import { loadBlockedTools } from "./integration-tool-catalog.ts";
import type { DefaultState } from "./defaults-in-force.ts";
import { listActiveIntegrationIds, listReachableConnections } from "./integration-connections.ts";
import { getSandboxBackend } from "./orchestrator/sandbox-backends.ts";
import { pinsBindingActor } from "./admin-pins-in-force.ts";

// ─────────────────────────────────── Types ────────────────────────────────────

/** The launch override: a run and a schedule fire never both carry one, so only `source` tells them apart. */
export interface LaunchOverrides {
  ids: ConnectionOverrides;
  source: Extract<ConnectionResolutionSource, "run_override" | "schedule_override">;
}

export function toLaunchOverrides(
  ids: ConnectionOverrides | null | undefined,
  source: LaunchOverrides["source"],
): LaunchOverrides | null {
  return ids ? { ids, source } : null;
}

export interface IntegrationRequirement {
  integrationId: string;
  manifest: IntegrationManifest;
  /** The EFFECTIVE selection (below) is non-empty or `"*"` — what the spawn resolver starts. */
  hasSelectedTools: boolean;
  /** What scopes are inferred from: the effective selection, `[]` when there is none. */
  agentTools: readonly string[] | "*";
  /** The agent's explicit oauth scopes — the only scope signal of an apiCall integration. */
  agentScopes: readonly string[];
  /** Its connection requirement is `required` (`manifestHasRequiredAuth`): active unselected. */
  hasMandatoryAuth?: boolean;
  /** The agent's `integrations_configuration[id].required` — not {@link hasMandatoryAuth}. */
  required: boolean;
  /** AFPS §4.1 `auth_key`: only rows on that auth are candidates, at every layer. */
  requiredAuthKey?: string;
  /** Effective selection (`tools[]`, else `default_tools`); absent → any auth serves it. */
  effectiveTools?: readonly string[] | "*";
  /**
   * A read of the server that calls no tool: its listing or its identity. Served without a
   * credential under the optional-connection rule ({@link servedWithoutConnection}), as an MCP
   * client sends without a token and reads a 200 or a 401.
   */
  serverRead?: boolean;
}

/**
 * The requirement of a credential-proxy call: the call needs a connection. A call that names no
 * tool selects nothing, so every declared auth serves it and it requires no scope. A call naming
 * the tool it runs selects that tool, as an agent selecting it would: only the auths serving it
 * are candidates, and the scopes its `tools_policy` entry requires apply.
 */
export function proxyRequirement(
  integrationId: string,
  manifest: IntegrationManifest,
  tool?: string,
): IntegrationRequirement {
  return {
    integrationId,
    manifest,
    hasSelectedTools: true,
    agentTools: tool !== undefined ? [tool] : [],
    agentScopes: [],
    required: true,
    ...(tool !== undefined ? { effectiveTools: [tool] } : {}),
  };
}

/** A pin as the cascade reads it: an admin pin in force (`userId` null, with its level) or a member's. */
type ResolverPin = Pick<
  PinRow,
  "integrationId" | "userId" | "connectionIds" | "allowAdditionalConnections"
> & { level?: GovernanceLevel };

/** A default in force as the cascade reads it, with the level it is stored at. */
type ResolverDefault = DefaultState & { level?: GovernanceLevel };

interface ResolveConnectionsInput {
  requirements: IntegrationRequirement[];
  /** Oldest first, as readiness lists them: the order candidates of equal standing keep. */
  accessibleConnections: ConnectionRow[];
  /** The admin pins in force (`userId` null) and the actor's member pins for (space, agent). */
  pins: ResolverPin[];
  launchOverrides?: LaunchOverrides | null;
  /** Per integration; `enforce` makes it the floor (absent an admin pin), else the soft default. */
  spaceDefaults?: Record<string, ResolverDefault> | null;
  actorUserId?: string | null;
  actorEndUserId?: string | null;
  /** Also resolve INERT integrations (never spawned): the agent-page picker still manages them. */
  includeInert?: boolean;
  /** Declared integrations switched off in `spaceId`: never walked through the cascade. */
  inactive?: { spaceId: string; integrationIds: ReadonlySet<string> };
  /** The caller opens each remote integration's server: one on a transport it cannot open is a gap. */
  opensRemoteServers?: boolean;
  /** The fallback binds nothing: the actor's own serving connections are a choice, one included. */
  noFallback?: boolean;
  /** The caller calls no server without a credential (a remote run): optional connections too. */
  noServeWithoutConnection?: boolean;
  /** Integrations that refuse a connection granting more than the requirement asks. */
  refusesBroader?: ReadonlySet<string>;
  /**
   * Per integration, its tools blocked in the space. A credential-proxy call passes none: a
   * blocked tool is refused before its connection is selected.
   */
  blockedTools?: ReadonlyMap<string, readonly string[]>;
}

// ─────────────────────────── Pure resolver (unit-tested) ──────────────────────

/** Inert: nothing the spawn resolver would start, so no verdict is needed — unless required. */
export function isInert(req: IntegrationRequirement): boolean {
  return (
    !req.required && !req.hasSelectedTools && req.agentScopes.length === 0 && !req.hasMandatoryAuth
  );
}

/**
 * What a run does with an integration on the cascade's verdict `bound` (its entry of the
 * resolution, `undefined` when the cascade gave it none) and whether its effective selection
 * exposes a tool: `carried` when a set binds it, or when it needs no verdict and has a tool to start
 * (an unauthenticated integration, AFPS §7.2); `unbound` on an empty set (nothing to bind, or
 * switched off in the space); `inert` with no verdict and no tool.
 */
export function cascadeVerdict(
  bound: readonly ResolvedConnection[] | undefined,
  exposesTools: boolean,
): "carried" | "unbound" | "inert" {
  if (bound === undefined) return exposesTools ? "carried" : "inert";
  return bound.length === 0 ? "unbound" : "carried";
}

/** Applies the rule (file header) per integration. */
export function resolveConnections(input: ResolveConnectionsInput): ConnectionResolutionResult {
  const resolved: ResolvedConnectionMap = {};
  const errors: ConnectionResolutionError[] = [];
  const warnings: ConnectionResolutionWarning[] = [];
  const servedWithoutConnection: ConnectionResolutionError[] = [];

  const actorUserId = input.actorUserId ?? null;
  const accessibleIndex = new Map(input.accessibleConnections.map((c) => [c.id, c]));
  const pinOf = (integrationId: string, userId: string | null) =>
    input.pins.find((p) => p.integrationId === integrationId && p.userId === userId) ?? null;
  const record = (integrationId: string, result: ResolveOneResult): void => {
    if (result.kind === "error") {
      errors.push(result.error);
      return;
    }
    // No snapshot key: the run hands these ids to the spawn resolver.
    if (result.kind === "served_without_connection") {
      servedWithoutConnection.push(result.item);
      warnings.push(servedWithoutConnectionWarning(result.item));
      return;
    }
    // `[]` when unbound, so the run's snapshot lists it with the launch's other unbound ones.
    resolved[integrationId] = result.value;
    if (result.kind === "unbound") warnings.push(result.warning);
  };

  for (const req of input.requirements) {
    // The agent's configuration, not a connection: refused even when inert or switched off.
    if (authKeyOnUnauthenticatedIntegration(req.manifest, req.requiredAuthKey)) {
      errors.push({
        integrationId: req.integrationId,
        code: "auth_key_on_unauthenticated_integration",
        requiredAuthKey: req.requiredAuthKey,
        message: `The agent requires auth '${req.requiredAuthKey}' for ${req.integrationId}, which declares no auth method — the agent's auth_key must be removed.`,
      });
      continue;
    }
    if (isInert(req) && !input.includeInert) continue;
    if (input.inactive?.integrationIds.has(req.integrationId)) {
      record(
        req.integrationId,
        gapOf(req, {
          code: "integration_not_active",
          message: integrationNotActiveMessage(req.integrationId, input.inactive.spaceId),
        }),
      );
      continue;
    }
    if (input.opensRemoteServers && getRemoteSource(req.manifest)?.transport === "sse") {
      record(
        req.integrationId,
        gapOf(req, {
          code: "integration_transport_unsupported",
          message:
            `Integration '${req.integrationId}' uses the SSE transport, which the platform does not ` +
            `support — its manifest must give the server's Streamable HTTP URL with ` +
            `source.remote.transport "streamable-http"`,
        }),
      );
      continue;
    }
    // AFPS §7.2 — binds no connection: no verdict, no warning, `required` asks nothing.
    if (isUnauthenticatedIntegration(req.manifest)) continue;

    const auth = authFilterOf(req);
    const blockedTools = input.blockedTools?.get(req.integrationId) ?? [];

    // The agent's configuration, not a connection: no connection, pin or override clears it.
    const misfit = authKeyServingNoSelectedTool(
      req.manifest,
      req.requiredAuthKey,
      req.effectiveTools,
    );
    if (misfit !== null) {
      errors.push({
        integrationId: req.integrationId,
        code: "auth_key_serves_no_selected_tool",
        requiredAuthKey: misfit.authKey,
        message: `The agent requires auth '${misfit.authKey}' for ${req.integrationId}, which exposes none of its selected tools (auths that do: ${misfit.servingAuthKeys.join(", ")}) — the agent's auth_key or its tool selection must change.`,
      });
      continue;
    }

    // Orphaned-auth guard: a row on an auth the CURRENT manifest no longer declares can never
    // produce a delivery plan, so it is no candidate at any layer.
    const live = input.accessibleConnections.filter(
      (c) =>
        c.integrationId === req.integrationId && (auth.live === null || auth.live.has(c.authKey)),
    );
    // AFPS §4.1 `auth_key`: pre-filtered so every layer honours it.
    const candidates =
      req.requiredAuthKey === undefined
        ? live
        : live.filter((c) => c.authKey === req.requiredAuthKey);
    const availableAuthKeys =
      req.requiredAuthKey !== undefined && candidates.length === 0 && live.length > 0
        ? [...new Set(live.map((c) => c.authKey))]
        : undefined;
    if (availableAuthKeys && req.required) {
      // Not `not_connected`: that would hide the real cause.
      record(
        req.integrationId,
        gapOf(
          req,
          authKeyMismatch({ ...req, auth, blockedTools }, req.requiredAuthKey!, availableAuthKeys),
        ),
      );
      continue;
    }

    const adminPin = pinOf(req.integrationId, null);
    const result = resolveOne({
      integrationId: req.integrationId,
      required: req.required,
      manifest: req.manifest,
      agentTools: req.agentTools,
      agentScopes: req.agentScopes,
      blockedTools,
      adminPin: adminPin && {
        ids: adminPin.connectionIds,
        allowsAdditions: adminPin.allowAdditionalConnections,
        level: adminPin.level,
      },
      spaceDefault: input.spaceDefaults?.[req.integrationId] ?? null,
      launchOverride: launchOverrideFor(input.launchOverrides, req.integrationId),
      memberPinIds:
        actorUserId === null
          ? null
          : (pinOf(req.integrationId, actorUserId)?.connectionIds ?? null),
      candidates,
      candidateIndex: new Map(candidates.map((c) => [c.id, c])),
      accessibleIndex,
      actorUserId,
      actorEndUserId: input.actorEndUserId ?? null,
      noFallback: input.noFallback,
      noServeWithoutConnection: input.noServeWithoutConnection,
      serverRead: req.serverRead,
      // An inert requirement asks nothing and no run binds it: judging it would refuse for none.
      refusesBroader: !isInert(req) && input.refusesBroader?.has(req.integrationId),
      auth,
      ...(availableAuthKeys ? { availableAuthKeys } : {}),
    });

    record(req.integrationId, result);
  }

  return { resolved, errors, warnings, servedWithoutConnection };
}

// ─────────────────────────── Per-integration core ─────────────────────────────

function launchOverrideFor(
  launch: LaunchOverrides | null | undefined,
  integrationId: string,
): ResolveOneArgs["launchOverride"] {
  const ids = launch?.ids[integrationId];
  return launch && ids ? { ids, source: launch.source } : null;
}

interface ResolveOneArgs {
  integrationId: string;
  required: boolean;
  manifest: IntegrationManifest;
  agentTools: readonly string[] | "*";
  agentScopes: readonly string[];
  /** The integration's tools blocked in the space. */
  blockedTools: readonly string[];
  adminPin: { ids: readonly string[]; allowsAdditions: boolean; level?: GovernanceLevel } | null;
  spaceDefault: ResolverDefault | null;
  launchOverride: { ids: readonly string[]; source: LaunchOverrides["source"] } | null;
  memberPinIds: readonly string[] | null;
  /** This integration's rows that survived the auth filters. */
  candidates: ConnectionRow[];
  candidateIndex: ReadonlyMap<string, ConnectionRow>;
  /** Before the auth filters: tells a row they dropped from one the actor cannot reach. */
  accessibleIndex: ReadonlyMap<string, ConnectionRow>;
  actorUserId: string | null;
  actorEndUserId: string | null;
  noFallback?: boolean;
  noServeWithoutConnection?: boolean;
  /** {@link IntegrationRequirement.serverRead} */
  serverRead?: boolean;
  refusesBroader?: boolean;
  /** Already applied to the candidates; kept to name the connect target on `not_connected`. */
  auth: AuthFilter;
  /** Set when the dep's `auth_key` filtered out every live row: the auths those rows use. */
  availableAuthKeys?: string[];
}

type ResolveOneResult =
  | { kind: "resolved"; value: ResolvedConnection[] }
  | { kind: "unbound"; value: []; warning: ConnectionResolutionWarning }
  | { kind: "served_without_connection"; item: ConnectionResolutionError }
  | { kind: "error"; error: ConnectionResolutionError };

/**
 * A layer's rows, or its first id not a candidate — a row of ANOTHER integration included, else
 * its credentials would be injected under this integration's auth.
 */
function ownedConns(
  args: ResolveOneArgs,
  ids: readonly string[],
): { rows: ConnectionRow[] } | { missingId: string; offAuthKey?: string } {
  const rows: ConnectionRow[] = [];
  for (const id of ids) {
    const conn = args.candidateIndex.get(id);
    if (!conn) {
      const dropped = args.accessibleIndex.get(id);
      return dropped?.integrationId === args.integrationId
        ? { missingId: id, offAuthKey: dropped.authKey }
        : { missingId: id };
    }
    rows.push(conn);
  }
  return { rows };
}

/** Why the auth filters dropped a reachable row: an orphaned auth, or not the dep's `auth_key`. */
function offAuthReason(auth: AuthFilter, authKey: string): string {
  return auth.live !== null && !auth.live.has(authKey)
    ? `is on auth '${authKey}', which the integration no longer declares`
    : `is on auth '${authKey}', not the auth '${auth.requiredAuthKey}' this agent requires`;
}

/** The layer that named a row: the source and level its snapshot entry carries. */
type Provenance = Pick<ResolvedConnection, "source" | "level">;

/** A row of a bound set and the layer that named it. */
interface BoundMember extends Provenance {
  row: ConnectionRow;
}

function membersOf(rows: ConnectionRow[], { source, level }: Provenance): BoundMember[] {
  return rows.map((row) => ({ row, source, level }));
}

/** Binds `members` whole, in their order: the first unhealthy one fails the set. */
function bindSet(args: ResolveOneArgs, members: readonly BoundMember[]): ResolveOneResult {
  const boundConnectionIds = members.map((m) => m.row.id);
  const value: ResolvedConnection[] = [];
  const labels: string[] = [];
  for (const { row, source, level } of members) {
    const health = checkHealth(args, row, source);
    if (health.kind === "error") {
      return { kind: "error", error: { ...health.error, boundConnectionIds } };
    }
    const label = dedupeLabel(health.value.label, labels, { maxLength: CONNECTION_LABEL_MAX });
    labels.push(label);
    value.push({ ...health.value, ...(level ? { level } : {}), label });
  }
  return { kind: "resolved", value };
}

type ExplicitSource = Exclude<ConnectionResolutionSource, "fallback_auto">;

interface ExplicitLayerRef {
  source: ExplicitSource;
  /** A governance layer's level (admin pin, default), when known. */
  level?: GovernanceLevel;
  code: "pinned_connection_unavailable" | "override_connection_unavailable";
  noun: string;
}

type ExplicitLayer<Ids = readonly string[] | null> = ExplicitLayerRef & { ids: Ids };

const ADMIN_PIN_LAYER: ExplicitLayerRef = {
  source: "admin_pin",
  code: "pinned_connection_unavailable",
  noun: "Pinned connection",
};

const MEMBER_PIN_LAYER: ExplicitLayerRef = {
  source: "member_pin",
  code: "pinned_connection_unavailable",
  noun: "Your pinned connection",
};

function defaultLayer(enforce: boolean, level: GovernanceLevel | undefined): ExplicitLayerRef {
  return {
    source: enforce ? "org_default_enforced" : "org_default",
    level,
    code: "pinned_connection_unavailable",
    noun: "Default connection",
  };
}

export function launchOverrideLayer(source: LaunchOverrides["source"]): ExplicitLayerRef {
  return {
    source,
    code: "override_connection_unavailable",
    noun: source === "run_override" ? "Run-override connection" : "Schedule-override connection",
  };
}

export function unavailableMemberError(
  integrationId: string,
  layer: ExplicitLayerRef,
  missingId: string,
  reason?: string,
): ConnectionResolutionError {
  const deleted = " — it may have been deleted or unshared";
  const hint = layer.code === "pinned_connection_unavailable" ? deleted : "";
  return {
    integrationId,
    code: layer.code,
    source: layer.source,
    message: `${layer.noun} '${missingId}' for ${integrationId} ${reason ?? `is not accessible${hint}`}.`,
  };
}

/**
 * Whether a selection may add connections to an admin pin's imposed set: the pin allows it and
 * no enforced default governs the integration in the space — the more restrictive rule wins.
 */
export function additionsOpen(adminPinAllows: boolean, defaultEnforced: boolean): boolean {
  return adminPinAllows && !defaultEnforced;
}

function resolveOne(args: ResolveOneArgs): ResolveOneResult {
  const enforcedIds = args.spaceDefault?.enforce ? args.spaceDefault.connectionIds : null;
  const override: ExplicitLayer<readonly string[]> | null = args.launchOverride
    ? { ids: args.launchOverride.ids, ...launchOverrideLayer(args.launchOverride.source) }
    : null;
  const floor: ExplicitLayer<readonly string[]> | null = args.adminPin
    ? { ids: args.adminPin.ids, ...ADMIN_PIN_LAYER, level: args.adminPin.level }
    : enforcedIds
      ? { ids: enforcedIds, ...defaultLayer(true, args.spaceDefault?.level) }
      : null;
  if (floor) {
    const open =
      args.adminPin !== null && additionsOpen(args.adminPin.allowsAdditions, enforcedIds !== null);
    const selection =
      override ??
      (open && args.memberPinIds !== null ? { ids: args.memberPinIds, ...MEMBER_PIN_LAYER } : null);
    return resolveGoverned(args, floor, selection, open);
  }

  const explicit: ExplicitLayer[] = [
    ...(override ? [override] : []),
    { ids: args.memberPinIds, ...MEMBER_PIN_LAYER },
    {
      ids: args.spaceDefault?.connectionIds ?? null,
      ...defaultLayer(false, args.spaceDefault?.level),
    },
  ];
  for (const layer of explicit) {
    if (layer.ids === null) continue;
    if (layer.ids.length === 0) return emptySet(args, layer);
    const owned = ownedConns(args, layer.ids);
    if ("missingId" in owned) return unavailableIn(args, layer, owned);
    return bindSet(args, membersOf(owned.rows, layer));
  }

  // Fallback.
  const serving = args.candidates.filter((c) => servesSelection(args.auth, c.authKey));
  // Health never switches the pick: a dead own row is still bound and answers needs_reconnection.
  const own = serving.filter((c) => isOwnedByActor(args, c));
  if (own.length === 1 && !args.noFallback) {
    return bindSet(args, membersOf(own, { source: "fallback_auto" }));
  }
  if (own.length > 0) {
    return errorOf(args, {
      code: "must_choose_connection",
      message: `Integration '${args.integrationId}' needs a connection choice — pick one.`,
      candidateConnections: rankedCandidates(args, serving),
    });
  }
  const gap = nothingOwnServes(args, serving);
  if (servedWithoutConnection(args)) {
    return {
      kind: "served_without_connection",
      item: { ...gap, integrationId: args.integrationId },
    };
  }
  return gapOf(args, gap);
}

/**
 * THE optional-connection rule: an optional connection, or a server read of any integration
 * ({@link IntegrationRequirement.serverRead}); no `auth_key` required, no candidate at all, own or
 * shared, and a selection that is not only `api_call`/`api_upload` tools (each always injects a
 * connection). A choice to make, a connection to reconnect or a layer's `[]` (any explicit layer)
 * never falls back.
 */
function servedWithoutConnection(args: ResolveOneArgs): boolean {
  return (
    !args.noServeWithoutConnection &&
    (args.serverRead === true || isConnectionOptional(args.manifest)) &&
    args.auth.requiredAuthKey === undefined &&
    args.candidates.length === 0 &&
    !selectsOnlyApiCallTools(args.manifest, args.agentTools)
  );
}

function selectsOnlyApiCallTools(
  manifest: IntegrationManifest,
  selection: readonly string[] | "*",
): boolean {
  if (isToolsWildcard(selection) || selection.length === 0) return false;
  const apiCallTools = syntheticToolNames(manifest);
  return selection.every((name) => apiCallTools.has(name));
}

function servedWithoutConnectionWarning(
  item: ConnectionResolutionError,
): ConnectionResolutionWarning {
  return {
    integrationId: item.integrationId,
    code: "integration_served_without_connection",
    ...(item.authKey ? { authKey: item.authKey } : {}),
    ...(item.requiredScopes ? { requiredScopes: item.requiredScopes } : {}),
    message:
      `No connection of integration '${item.integrationId}' is in reach; its connection is ` +
      "optional, so its server is called without a credential. Connect an account to use it " +
      "with one.",
  };
}

/**
 * `floor ∪ selection` (file header): the imposed set whole, then the selection's ids it does
 * not name. An addition under closed additions is `override_outranked` (only a launch override
 * selects there); each row fails on the layer that named it.
 */
function resolveGoverned(
  args: ResolveOneArgs,
  floor: ExplicitLayer<readonly string[]>,
  selection: ExplicitLayer<readonly string[]> | null,
  open: boolean,
): ResolveOneResult {
  const floorIds = [...new Set(floor.ids)];
  const additions = [...new Set(selection?.ids ?? [])].filter((id) => !floorIds.includes(id));
  const imposed = `the set ${LAYER_PHRASE[floor.source]} imposes`;
  if (selection && additions.length > 0 && !open) {
    return errorOf(args, {
      code: "override_outranked",
      source: selection.source,
      message: `${selection.noun}s for ${args.integrationId} add connections outside ${imposed}, which allows no addition — drop them: that set is bound whatever the override names.`,
    });
  }
  // `additions` is empty without a selection, so `adding` names a layer only when one adds.
  const adding = selection ?? floor;
  const union = [...floorIds, ...additions];
  if (union.length > MAX_CONNECTIONS_PER_INTEGRATION) {
    return errorOf(args, {
      code: "connection_set_too_large",
      source: adding.source,
      boundConnectionIds: union,
      message: `${union.length} connections would bind to ${args.integrationId} — ${floorIds.length} of ${imposed} plus ${additions.length} added by ${LAYER_PHRASE[adding.source]} — past the cap of ${MAX_CONNECTIONS_PER_INTEGRATION}: drop some additions.`,
    });
  }
  if (union.length === 0) return emptySet(args, floor);
  const floorRows = ownedConns(args, floorIds);
  if ("missingId" in floorRows) return unavailableIn(args, floor, floorRows);
  const added = ownedConns(args, additions);
  if ("missingId" in added) return unavailableIn(args, adding, added);
  return bindSet(args, [...membersOf(floorRows.rows, floor), ...membersOf(added.rows, adding)]);
}

/** A layer's `[]` — or an empty floor with no addition: the absence was chosen, no connect target. */
function emptySet(args: ResolveOneArgs, layer: ExplicitLayerRef): ResolveOneResult {
  if (!args.required) {
    return {
      kind: "unbound",
      value: [],
      warning: {
        integrationId: args.integrationId,
        code: "integration_unbound",
        source: layer.source,
        message: `Integration '${args.integrationId}' is bound to no connection by ${LAYER_PHRASE[layer.source]}; the run proceeds without it.`,
      },
    };
  }
  return errorOf(args, {
    code: "required_integration_unbound",
    source: layer.source,
    boundConnectionIds: [],
    message: `${layer.noun} set for ${args.integrationId} is empty, but the agent requires this integration — name a connection there, or remove the empty set.`,
  });
}

function unavailableIn(
  args: ResolveOneArgs,
  layer: ExplicitLayerRef,
  owned: { missingId: string; offAuthKey?: string },
): ResolveOneResult {
  return {
    kind: "error",
    error: unavailableMemberError(
      args.integrationId,
      layer,
      owned.missingId,
      owned.offAuthKey === undefined ? undefined : offAuthReason(args.auth, owned.offAuthKey),
    ),
  };
}

/** `serving` as a `must_choose_connection` item lists it: readiness's `candidates[]` order. */
function rankedCandidates(args: ResolveOneArgs, serving: ConnectionRow[]): ConnectionCandidate[] {
  return rankByLeastPrivilege(args, serving).map(({ row, ...standing }) =>
    candidateOf(args, row, standing),
  );
}

type ScopeSelection = Pick<
  ResolveOneArgs,
  "manifest" | "agentTools" | "agentScopes" | "blockedTools"
>;
type ScopedRow = Pick<ConnectionRow, "authKey" | "scopesGranted" | "needsReconnection">;

/** A candidate's grant against the selection. */
type CandidateStanding = Pick<
  ConnectionCandidate,
  "missingScopes" | "extraScopes" | "refusedBroader"
>;

/** The standing of a row no selection is judged against (the credential proxy). */
export const UNJUDGED_CANDIDATE: CandidateStanding = {
  missingScopes: [],
  extraScopes: [],
  refusedBroader: false,
};

/**
 * `rows` least privilege first, each with its fit, the scopes the selection misses on it and, on a
 * `broader` row only, those it does not ask for ({@link excessScopesOf}) and whether the
 * integration refuses it for them.
 * Ordered by fit (`CONNECTION_SCOPE_FITS`), then what the agent misses, what the row grants
 * beyond the agent's scopes and the auth's `required_scopes`, what it misses of those, breadth,
 * then health: a narrow row (dead, or short of a newer required scope) stays ahead of a broader one. Ties keep
 * the given order. Breadth counts catalog scopes only (IdP echoes aside), `implies` expanded:
 * an umbrella is never narrower.
 */
export function rankByLeastPrivilege<T extends ScopedRow>(
  selection: ScopeSelection & Pick<ResolveOneArgs, "refusesBroader">,
  rows: readonly T[],
): ({ row: T; scopeFit: ConnectionScopeFit } & CandidateStanding)[] {
  const { manifest } = selection;
  const standings = rows.map((row) => {
    const { authKey } = row;
    const auth = manifest.auths?.[authKey];
    const always = authRequiredScopes(manifest, authKey);
    const declared = partitionScopesByAuthCatalog(
      auth,
      expandScopesGranted(row.scopesGranted, manifest, authKey),
    ).declared;
    const missingScopes = missingScopesOf(selection, row);
    const excess = excessScopesOf(selection, row);
    const excessScopes = excess.scopes;
    const scopeFit: ConnectionScopeFit =
      missingScopes.length > 0
        ? "missing"
        : !excess.judged
          ? "unjudged"
          : excessScopes.length > 0
            ? "broader"
            : "exact";
    const order = [
      CONNECTION_SCOPE_FITS.indexOf(scopeFit),
      missingScopes.length,
      excessScopes.length,
      scopesNotCovered(always, row.scopesGranted, manifest, authKey).length,
      declared.length,
      Number(row.needsReconnection),
    ];
    const extraScopes = scopeFit === "broader" ? excessScopes : [];
    const refusedBroader = scopeFit === "broader" && selection.refusesBroader === true;
    return { row, scopeFit, missingScopes, extraScopes, refusedBroader, order };
  });
  standings.sort((a, b) => {
    const at = a.order.findIndex((key, i) => key !== b.order[i]);
    return at === -1 ? 0 : a.order[at]! - b.order[at]!;
  });
  return standings.map(({ order: _, ...standing }) => standing);
}

/**
 * The scopes `conn` grants beyond the selection's and the auth's `required_scopes` (`implies`
 * expanded, identity scopes aside). `judged`: only an oauth2 catalog says these are extra access,
 * so only then do they make a row `broader` or `excess_scopes`; unjudged they only order rows.
 * The scopes of a selected tool the space blocks are none: a block never turns the connections
 * already bound into refused ones.
 */
function excessScopesOf(
  selection: ScopeSelection,
  conn: Pick<ConnectionRow, "authKey" | "scopesGranted">,
): { judged: boolean; scopes: string[] } {
  const { manifest } = selection;
  const { authKey } = conn;
  const auth = manifest.auths?.[authKey];
  const allowed = new Set(
    expandScopesGranted(
      [
        ...oauthScopesForAuth({ ...selection, blockedTools: [] }, authKey),
        ...authRequiredScopes(manifest, authKey),
      ],
      manifest,
      authKey,
    ),
  );
  const { declared } = partitionScopesByAuthCatalog(
    auth,
    expandScopesGranted(conn.scopesGranted, manifest, authKey),
  );
  return {
    judged: judgesExtraScopes(auth),
    scopes: declared.filter((scope) => !allowed.has(scope) && !isIdentityScope(scope)),
  };
}

function missingScopesOf(
  selection: ScopeSelection,
  conn: Pick<ConnectionRow, "authKey" | "scopesGranted">,
): string[] {
  return missingScopesForConnection({
    manifest: selection.manifest,
    authKey: conn.authKey,
    granted: conn.scopesGranted,
    agentTools: selection.agentTools,
    agentScopes: selection.agentScopes,
    blockedTools: selection.blockedTools,
  });
}

/** Who can change the binding, and whether the existing grant can be upgraded in place. */
function connectionRemedy(
  source: ConnectionResolutionSource,
  canUpgrade: boolean,
): InsufficientScopesRemedy {
  if (source === "admin_pin" || source === "org_default_enforced") return "rebind_by_admin";
  if (source === "schedule_override") return "rebind_by_schedule_owner";
  return canUpgrade ? "upgrade_or_new" : "new_connection";
}

const LAYER_PHRASE: Record<ExplicitSource, string> = {
  admin_pin: "an admin pin",
  org_default_enforced: "an enforced org default",
  run_override: "this run's connection_overrides",
  schedule_override: "the schedule's connection_overrides",
  member_pin: "your pin",
  org_default: "an org default",
};

/**
 * `integration_not_active`, with its remedy: the activation door, which asks its own permission.
 * One wording for the gate, readiness and the activation `warnings[]`; each adds its consequence.
 */
export function integrationNotActiveMessage(integrationId: string, spaceId: string): string {
  return (
    `Integration '${integrationId}' is not active in this space — activate it with ` +
    `POST /api/spaces/${spaceId}/packages {"packageId":"${integrationId}"}`
  );
}

/** A degraded state's twin code: a `required` integration in it is refused, any other is not. */
type GapCode = Exclude<
  ConnectionResolutionWarningCode,
  "integration_unbound" | "integration_served_without_connection"
>;

/** The state alone; {@link gapOf} adds the integration and finishes `message` per severity. */
type Gap = Omit<ConnectionResolutionWarning, "integrationId" | "code"> & { code: GapCode };

function gapOf(req: { integrationId: string; required: boolean }, gap: Gap): ResolveOneResult {
  const item = { ...gap, integrationId: req.integrationId };
  return req.required
    ? { kind: "error", error: { ...item, message: `${gap.message}.` } }
    : {
        kind: "unbound",
        value: [],
        warning: { ...item, message: `${gap.message}; the run proceeds without it.` },
      };
}

/** Connecting the dep's own `auth_key` clears it, so it carries that connect target. */
function authKeyMismatch(
  args: ConnectTargetArgs & { integrationId: string },
  requiredAuthKey: string,
  availableAuthKeys: string[],
): Gap {
  return {
    code: "auth_key_mismatch",
    requiredAuthKey,
    availableAuthKeys,
    ...connectTarget(args),
    message: `Integration '${args.integrationId}' requires auth '${requiredAuthKey}' but the actor's accessible connections use [${availableAuthKeys.join(", ")}]`,
  };
}

/** No layer bound a set and the actor owns no serving connection: why. */
function nothingOwnServes(args: ResolveOneArgs, serving: ConnectionRow[]): Gap {
  const { requiredAuthKey } = args.auth;
  if (args.availableAuthKeys && requiredAuthKey !== undefined) {
    return authKeyMismatch(args, requiredAuthKey, args.availableAuthKeys);
  }
  if (serving.length > 0) {
    return {
      code: "must_choose_connection",
      candidateConnections: rankedCandidates(args, serving),
      message: `Integration '${args.integrationId}' has only connections shared by other members — choose one explicitly (member pin or run override), or connect your own`,
    };
  }
  return {
    code: "not_connected",
    ...connectTarget(args),
    message:
      args.candidates.length === 0
        ? `Integration '${args.integrationId}' has no connection accessible to this actor`
        : `Integration '${args.integrationId}' has no connection accessible to this actor on an auth that exposes the agent's selected tools`,
  };
}

type ConnectTargetArgs = ScopeSelection & Pick<ResolveOneArgs, "auth">;

/** The auth and scopes a connect flow needs, so its consent clears the next resolution. */
function connectTarget(args: ConnectTargetArgs): { authKey?: string; requiredScopes?: string[] } {
  const authKey = connectTargetAuthKey(args);
  if (authKey === null) return {};
  // An oauth2 auth always names its scopes, `[]` included: a kickoff sent none requests the
  // integration's default connection instead.
  return args.manifest.auths?.[authKey]?.type === "oauth2"
    ? { authKey, requiredScopes: oauthScopesForAuth(args, authKey) }
    : { authKey };
}

/** The rows a requirement may bind or offer — the 409's candidates and the picker's alike. */
export function servingCandidates<T>(
  req: Pick<IntegrationRequirement, "manifest" | "requiredAuthKey" | "effectiveTools">,
  rows: readonly T[],
  authKeyOf: (row: T) => string,
): T[] {
  const auth = authFilterOf(req);
  return rows.filter((row) => servesSelection(auth, authKeyOf(row)));
}

/** Declared auths, the dep's AFPS §4.1 `auth_key`, auths serving the selection; `null` = any. */
interface AuthFilter {
  live: ReadonlySet<string> | null;
  requiredAuthKey?: string;
  serving: ReadonlySet<string> | null;
}

function authFilterOf(
  req: Pick<IntegrationRequirement, "manifest" | "requiredAuthKey" | "effectiveTools">,
): AuthFilter {
  return {
    live: manifestAuthKeySet(req.manifest),
    serving: authKeysServingSelection(req.manifest, req.effectiveTools),
    ...(req.requiredAuthKey !== undefined ? { requiredAuthKey: req.requiredAuthKey } : {}),
  };
}

function servesSelection(auth: AuthFilter, key: string): boolean {
  return (
    (auth.live === null || auth.live.has(key)) &&
    (auth.requiredAuthKey === undefined || key === auth.requiredAuthKey) &&
    (auth.serving === null || auth.serving.has(key))
  );
}

function servesAuth(args: Pick<ResolveOneArgs, "auth">, authKey: string): boolean {
  return args.auth.serving === null || args.auth.serving.has(authKey);
}

/**
 * The auth a fresh connect flow must target: the dep's declared `auth_key`, else the single
 * serving auth of any type, else the single serving `oauth2` one (the only type a connect link
 * is minted for); `null` when that is ambiguous, and the user chooses.
 */
function connectTargetAuthKey(args: ConnectTargetArgs): string | null {
  if (args.auth.requiredAuthKey !== undefined) {
    const key = declaredAuthKey(args.manifest, args.auth.requiredAuthKey);
    return key !== null && servesAuth(args, key) ? key : null;
  }
  const serving = Object.entries(args.manifest.auths ?? {}).filter(([key]) =>
    servesAuth(args, key),
  );
  const pick = serving.length === 1 ? serving : serving.filter(([, a]) => a.type === "oauth2");
  return pick.length === 1 ? pick[0]![0] : null;
}

/** `key` while the manifest still declares it, else `null`: a dropped auth is no connect target. */
function declaredAuthKey(manifest: IntegrationManifest, key: string): string | null {
  return manifest.auths?.[key] ? key : null;
}

function oauthScopesForAuth(args: ScopeSelection, authKey: string): string[] {
  if (args.manifest.auths?.[authKey]?.type !== "oauth2") return [];
  return requiredScopesForAgent({
    manifest: args.manifest,
    authKey,
    agentTools: args.agentTools,
    agentScopes: args.agentScopes,
    blockedTools: args.blockedTools,
  });
}

function isOwnedByActor(
  actor: ActorIdentity,
  conn: Pick<ConnectionRow, "userId" | "endUserId">,
): boolean {
  return actorOwns(actorFromIds(actor.actorUserId, actor.actorEndUserId), conn);
}

interface ActorIdentity {
  actorUserId: string | null;
  actorEndUserId: string | null;
}

export function actorIdentityOf(actor: Actor): ActorIdentity {
  return {
    actorUserId: actor.type === "user" ? actor.id : null,
    actorEndUserId: actor.type === "end_user" ? actor.id : null,
  };
}

/** A candidate row as the 409 carries it, with its standing against the selection. */
export function candidateOf(
  actor: ActorIdentity,
  conn: Pick<
    ConnectionRow,
    "id" | "label" | "accountId" | "needsReconnection" | "userId" | "endUserId" | "scopesGranted"
  >,
  { missingScopes, extraScopes, refusedBroader }: CandidateStanding,
): ConnectionCandidate {
  return {
    id: conn.id,
    label: conn.label,
    accountId: conn.accountId,
    ownedByActor: isOwnedByActor(actor, conn),
    needsReconnection: conn.needsReconnection,
    scopesGranted: conn.scopesGranted,
    missingScopes,
    extraScopes,
    refusedBroader,
  };
}

type CheckHealthResult =
  | { kind: "resolved"; value: ResolvedConnection }
  | { kind: "error"; error: ConnectionResolutionError };

function checkHealth(
  args: ResolveOneArgs,
  conn: ConnectionRow,
  source: ResolvedConnection["source"],
): CheckHealthResult {
  const ownedByActor = isOwnedByActor(args, conn);

  // Checked first: neither a reconnect nor a scope upgrade gives this auth a tool.
  if (!servesAuth(args, conn.authKey)) {
    const serving = [...args.auth.serving!].join(", ");
    return errorOf(args, {
      code: "auth_serves_no_selected_tool",
      connectionId: conn.id,
      source,
      message: `Connection '${conn.label}' for ${args.integrationId} uses auth '${conn.authKey}', which exposes none of the agent's selected tools (auths that do: ${serving}) — remove it from the set.`,
    });
  }

  if (conn.needsReconnection) {
    const authKey = declaredAuthKey(args.manifest, conn.authKey);
    const identified = displayAccountId(conn.accountId) !== null;
    return errorOf(args, {
      code: "needs_reconnection",
      ...(!identified && { remedy: connectionRemedy(source, false) }),
      // Identifies the failing binding. Forward the id to reconnect only for a verifiable account.
      connectionId: conn.id,
      // No `requiredScopes`: the reconnect re-consents what the row holds plus the auth's `required_scopes`,
      // adding no agent's scopes; a row still short afterwards answers `insufficient_scopes`.
      ...(authKey !== null ? { authKey } : {}),
      ownedByActor,
      source,
      message: identified
        ? `Connection for ${args.integrationId} needs to be reconnected.`
        : `Connection for ${args.integrationId} has no verifiable account. Choose another connection or ask an administrator to replace the binding. Existing shares, pins and schedules still use the original connection.`,
    });
  }

  const missing = missingScopesOf(args, conn);
  if (missing.length > 0) {
    return errorOf(args, {
      code: "insufficient_scopes",
      remedy: connectionRemedy(source, ownedByActor && displayAccountId(conn.accountId) !== null),
      connectionId: conn.id,
      authKey: conn.authKey,
      missingScopes: missing,
      // The FULL requirement, not the diff: some providers treat each consent as the whole grant.
      requiredScopes: oauthScopesForAuth(args, conn.authKey),
      ownedByActor,
      source,
      message: `Connection for ${args.integrationId} is missing required permissions: ${missing.join(", ")}.`,
    });
  }

  const { judged, scopes: excess } = excessScopesOf(args, conn);
  if (args.refusesBroader && judged && excess.length > 0) {
    return errorOf(args, {
      code: "excess_scopes",
      // Never an upgrade: a re-consent only adds to what the row holds.
      remedy: connectionRemedy(source, false),
      connectionId: conn.id,
      authKey: conn.authKey,
      extraScopes: excess,
      requiredScopes: oauthScopesForAuth(args, conn.authKey),
      ownedByActor,
      source,
      message: `Connection for ${args.integrationId} grants more permissions than the agent asks for: ${excess.join(", ")}. This integration refuses broader connections (setting refuse_broader_connections): choose a narrower connection, create one with only the agent's permissions, or have the agent's manifest ask for these (\`integrations_configuration["${args.integrationId}"].scopes\`).`,
    });
  }

  return {
    kind: "resolved",
    value: { connectionId: conn.id, source, label: conn.label, accountId: conn.accountId },
  };
}

function errorOf(
  args: { integrationId: string },
  partial: Omit<ConnectionResolutionError, "integrationId">,
): { kind: "error"; error: ConnectionResolutionError } {
  return {
    kind: "error",
    error: {
      integrationId: args.integrationId,
      ...partial,
    },
  };
}

// ─────────────────────────── DB orchestrator ──────────────────────────────────

interface ResolveConnectionsForRunInput {
  agentManifest: Record<string, unknown>;
  packageId: string;
  actor: Actor;
  scope: SpaceScope;
  launchOverrides?: LaunchOverrides | null;
  includeInert?: boolean;
  noFallback?: boolean;
  noServeWithoutConnection?: boolean;
  /** Integrations the write being judged switches on in the space: resolved as active there. */
  activating?: ReadonlySet<string>;
  manifestCache?: IntegrationManifestCache;
}

/** The requirement of each integration `agentManifest` declares whose manifest loads. */
async function requirementsOf(
  agentManifest: Record<string, unknown>,
  manifestCache: IntegrationManifestCache = new Map(),
): Promise<IntegrationRequirement[]> {
  const entries = parseManifestIntegrations(agentManifest);
  seedIntegrationManifests(
    entries.map((entry) => entry.id),
    manifestCache,
  );
  const requirements = await Promise.all(
    entries.map((entry) => buildRequirement(entry, manifestCache)),
  );
  return requirements.filter((r): r is IntegrationRequirement => r !== null);
}

/** The integrations `agentManifest` requires: the run gate refuses it where one is not active. */
export async function requiredIntegrationIds(
  agentManifest: Record<string, unknown>,
  manifestCache?: IntegrationManifestCache,
): Promise<string[]> {
  const requirements = await requirementsOf(agentManifest, manifestCache);
  return requirements.filter((req) => req.required).map((req) => req.integrationId);
}

/** A declared integration not active in the space, with the agent's `required` flag. */
export interface InactiveDeclaredIntegration {
  integrationId: string;
  required: boolean;
}

/** What a manifest declares of integrations, at the versions it pins. */
export interface DeclaredIntegrations {
  /** Of those whose manifest loads. */
  requirements: IntegrationRequirement[];
  /** One does not load, or its pin selects no published version: every launch is refused. */
  unavailable: boolean;
}

/** Per manifest (input order), its integrations. Published pins are read in one batch across the list. */
export async function declaredIntegrations(
  agentManifests: readonly Record<string, unknown>[],
  orgId: string,
): Promise<DeclaredIntegrations[]> {
  const pinned = await activationManifestCaches(agentManifests, orgId);
  return Promise.all(
    agentManifests.map(async (manifest, i) => {
      const { manifests, unresolved } = pinned[i]!;
      const declared = manifests.size;
      const requirements = await requirementsOf(manifest, manifests);
      return { requirements, unavailable: unresolved || requirements.length < declared };
    }),
  );
}

/**
 * Per manifest (input order), the requirements of the integrations a run of it uses: its
 * {@link declaredIntegrations} that load, inert ones skipped as the run gate skips them.
 */
export async function usedIntegrations(
  agentManifests: readonly Record<string, unknown>[],
  orgId: string,
): Promise<IntegrationRequirement[][]> {
  const declared = await declaredIntegrations(agentManifests, orgId);
  return declared.map(({ requirements }) => requirements.filter((req) => !isInert(req)));
}

/**
 * Per agent, the {@link usedIntegrations} not active in `spaceId`, with the agent's `required` flag:
 * the input of the run gate's `integration_not_active` (an error when `required`).
 */
export async function inactiveAmong(
  used: readonly (readonly IntegrationRequirement[])[],
  spaceId: string,
): Promise<InactiveDeclaredIntegration[][]> {
  const ids = [...new Set(used.flat().map((req) => req.integrationId))];
  const activeIds = await listActiveIntegrationIds(ids, spaceId);
  return used.map((reqs) =>
    reqs
      .filter((req) => !activeIds.has(req.integrationId))
      .map(({ integrationId, required }) => ({ integrationId, required })),
  );
}

/** Per manifest, the ids of its {@link inactiveAmong} integrations it declares `required`. */
export async function inactiveRequiredIntegrationIds(
  agentManifests: readonly Record<string, unknown>[],
  scope: SpaceScope,
): Promise<string[][]> {
  return (
    await inactiveAmong(await usedIntegrations(agentManifests, scope.orgId), scope.spaceId)
  ).map(requiredIds);
}

/** The ids of the `required` ones among an agent's inactive integrations: they refuse its launch. */
export function requiredIds(inactive: readonly InactiveDeclaredIntegration[]): string[] {
  return inactive.filter((entry) => entry.required).map((entry) => entry.integrationId);
}

/**
 * The integrations a run of `agentManifest` resolves a set for, whoever runs it and whatever the
 * layers hold: those it declares whose manifest loads and that are not inert.
 */
export async function integrationsResolvedForRun(
  agentManifest: Record<string, unknown>,
  manifestCache?: IntegrationManifestCache,
): Promise<string[]> {
  const requirements = await requirementsOf(agentManifest, manifestCache);
  return requirements.filter((req) => !isInert(req)).map((req) => req.integrationId);
}

/** An integration whose runner starts in the run's sandbox. */
function runsInSandbox(req: IntegrationRequirement): boolean {
  return getIntegrationSourceKind(req.manifest) === "local";
}

/** Whether a run starts it in its sandbox on the cascade's verdict `bound` ({@link cascadeVerdict}). */
const carriedInSandbox = (
  req: IntegrationRequirement,
  bound: readonly ResolvedConnection[] | undefined,
): boolean => runsInSandbox(req) && cascadeVerdict(bound, req.hasSelectedTools) === "carried";

/** Whether `agentManifest` declares an integration that runs in a sandbox, bound or not. */
export async function declaresLocalIntegration(
  agentManifest: Record<string, unknown>,
  manifestCache?: IntegrationManifestCache,
): Promise<boolean> {
  return (await requirementsOf(agentManifest, manifestCache)).some(runsInSandbox);
}

/**
 * Whether a run of `agentManifest` needs a sandbox this instance does not have: it has no sandbox
 * backend, and the run carries an integration with a local source on the run cascade's
 * `resolution` ({@link cascadeVerdict}: bound, or needing no connection, and active in the
 * space). One the cascade refuses carries nothing (its refusal is the launch's answer). Read off
 * the manifests `manifestCache` holds (the run's frozen ones); no connection is read, no
 * credential decrypted.
 */
export async function sandboxMissingFor(
  agentManifest: Record<string, unknown>,
  resolution: {
    resolved: ResolvedConnectionMap | null;
    errors?: readonly Pick<ConnectionResolutionError, "integrationId">[];
  },
  manifestCache?: IntegrationManifestCache,
): Promise<boolean> {
  if (getSandboxBackend() !== null) return false;
  const refused = new Set(resolution.errors?.map((e) => e.integrationId));
  const requirements = await requirementsOf(agentManifest, manifestCache);
  return requirements.some(
    (req) =>
      !refused.has(req.integrationId) &&
      carriedInSandbox(req, resolution.resolved?.[req.integrationId]),
  );
}

/**
 * Whether a launch in `spaceId` is refused for these integrations whatever accounts its person
 * connects: the cascade refuses one with no connection for another reason than that, or a run
 * needs a sandbox this instance does not have. An optional integration may be left unbound, so
 * one that needs an account refuses nothing.
 */
export function refusedWhateverConnected(
  { requirements, unavailable }: DeclaredIntegrations,
  spaceId: string,
  activeIds: ReadonlySet<string>,
): boolean {
  if (unavailable) return true;
  const inactive = requirements.map((req) => req.integrationId).filter((id) => !activeIds.has(id));
  const { errors, resolved } = resolveConnections({
    requirements,
    accessibleConnections: [],
    pins: [],
    opensRemoteServers: true,
    inactive: { spaceId, integrationIds: new Set(inactive) },
  });
  if (errors.some((error) => error.code !== "not_connected")) return true;
  if (getSandboxBackend() !== null) return false;
  const toConnect = new Set(errors.map((error) => error.integrationId));
  return requirements.some((req) =>
    toConnect.has(req.integrationId)
      ? runsInSandbox(req)
      : carriedInSandbox(req, resolved[req.integrationId]),
  );
}

/** What the space and its organization decided on these integrations that a scope verdict reads. */
export async function loadScopeRules(
  scope: SpaceScope,
  integrationIds: readonly string[],
): Promise<Required<Pick<ResolveConnectionsInput, "refusesBroader" | "blockedTools">>> {
  const [refusesBroader, blockedTools] = await Promise.all([
    broaderConnectionsRefused(scope.spaceId, integrationIds),
    loadBlockedTools(scope, integrationIds),
  ]);
  return { refusesBroader, blockedTools };
}

export async function resolveConnectionsForRun(
  input: ResolveConnectionsForRunInput,
): Promise<ConnectionResolutionResult> {
  const validReqs = await requirementsOf(input.agentManifest, input.manifestCache);
  if (validReqs.length === 0) {
    return { resolved: {}, errors: [], warnings: [], servedWithoutConnection: [] };
  }

  const { actorUserId, actorEndUserId } = actorIdentityOf(input.actor);

  const integrationIds = validReqs.map((r) => r.integrationId);
  const [accessibleConnections, pins, spaceDefaults, activeIds, scopeRules] = await Promise.all([
    listReachableConnections(
      { spaceId: input.scope.spaceId, actor: input.actor },
      "usable",
      integrationIds,
    ),
    pinsBindingActor(db, input.scope.spaceId, input.packageId, actorUserId, integrationIds),
    listSpaceDefaultsForResolver(input.scope.spaceId),
    listActiveIntegrationIds(integrationIds, input.scope.spaceId),
    loadScopeRules(input.scope, integrationIds),
  ]);

  return resolveConnections({
    requirements: validReqs,
    accessibleConnections,
    pins,
    spaceDefaults,
    ...scopeRules,
    launchOverrides: input.launchOverrides ?? null,
    actorUserId,
    actorEndUserId,
    includeInert: input.includeInert ?? false,
    opensRemoteServers: true,
    noFallback: input.noFallback,
    noServeWithoutConnection: input.noServeWithoutConnection,
    inactive: {
      spaceId: input.scope.spaceId,
      integrationIds: new Set(
        integrationIds.filter((id) => !activeIds.has(id) && !input.activating?.has(id)),
      ),
    },
  });
}

/** `versionRef`: the launch's `runs.version_ref`, not necessarily the draft readiness reads. */
export function missingIntegrationConnection(
  errors: ValidationFieldError[],
  versionRef?: string,
): ApiError {
  return new ApiError({
    status: 409,
    code: "missing_integration_connection",
    title: "Missing Integration Connection",
    detail: errors[0]!.message,
    errors,
    ...(versionRef ? { extensions: { version_ref: versionRef } } : {}),
  });
}

/**
 * An integration a run serves without a credential, with what a server asking for one is
 * answered: the connect item (`upstream_connection_required`) and its auth's scope catalog.
 */
export interface ServedWithoutConnection {
  integrationId: string;
  connect: ResolutionFieldError;
  auth: { scope_catalog?: readonly { value: string }[] } | undefined;
}

export interface ConnectionSnapshot {
  /** `null` when empty; all-`[]` kept. */
  resolved: ResolvedConnectionMap | null;
  /** One per warning: `[]` of `resolved`, or served without a credential. */
  integrationsUnbound: RunIntegrationUnbound[];
  /** The integrations served without a credential: the spawn resolver's and the run loop's. */
  servedWithoutConnection: ServedWithoutConnection[];
}

type ResolveRunConnectionsOutcome =
  ({ ok: true } & ConnectionSnapshot) | { ok: false; error: ApiError };

/** The run's connection snapshot, else the kickoff 409. */
export async function resolveRunConnectionsOrError(
  input: ResolveConnectionsForRunInput,
  versionRef: string,
): Promise<ResolveRunConnectionsOutcome> {
  // Kept to read the manifests the resolution loaded, for the auths of the ones served without.
  const manifestCache = input.manifestCache ?? new Map();
  const resolution = await resolveConnectionsForRun({ ...input, manifestCache });
  if (resolution.errors.length > 0) {
    return {
      ok: false,
      error: missingIntegrationConnection(
        resolution.errors.map(translateResolutionError),
        versionRef,
      ),
    };
  }
  return { ok: true, ...(await connectionSnapshot(resolution, manifestCache)) };
}

/** What a run records of `resolution`, and what serves its integrations without a credential. */
export async function connectionSnapshot(
  resolution: Pick<ConnectionResolutionResult, "resolved" | "warnings" | "servedWithoutConnection">,
  manifestCache: IntegrationManifestCache,
): Promise<ConnectionSnapshot> {
  return {
    resolved: Object.keys(resolution.resolved).length > 0 ? resolution.resolved : null,
    integrationsUnbound: resolution.warnings.map(({ integrationId, code, source }) => ({
      integrationId,
      code,
      ...(source ? { source } : {}),
    })),
    servedWithoutConnection: await Promise.all(
      resolution.servedWithoutConnection.map(async (item) => {
        const loaded = await fetchIntegrationManifest(item.integrationId, manifestCache);
        return {
          integrationId: item.integrationId,
          connect: translateResolutionError(item),
          auth:
            loaded.ok && item.authKey !== undefined
              ? loaded.manifest.auths?.[item.authKey]
              : undefined,
        };
      }),
    ),
  };
}

type ResolutionItem = ConnectionResolutionError | ConnectionResolutionWarning;

const connectFlowCodes: ReadonlySet<string> = new Set(CONNECT_FLOW_CODES);

/** The codes a fresh connect clears: their item carries its target, and earns a connect offer. */
export const FRESH_CONNECT_CODES: ReadonlySet<string> = new Set([
  "not_connected",
  "auth_key_mismatch",
  "integration_served_without_connection",
]);

/**
 * A resolution error (a 409 item) or warning (a launch `warnings` item) as the wire-format
 * `ResolutionFieldError`, one per integration on `integrations.{packageId}`.
 */
export function translateResolutionError(e: ResolutionItem): ResolutionFieldError {
  const title = TITLE_BY_CODE[e.code];
  return {
    field: `integrations.${e.integrationId}`,
    code: e.code,
    title,
    message: e.message,
    ...(e.source ? { source: e.source } : {}),
    // Relayed even empty: "none you may pick" is then the answer.
    ...(e.candidateConnections
      ? {
          candidate_connections: e.candidateConnections.map((c) => ({
            id: c.id,
            label: c.label,
            account_id: c.accountId,
            owned_by_actor: c.ownedByActor,
            needs_reconnection: c.needsReconnection,
            scopes_granted: c.scopesGranted,
            missing_scopes: c.missingScopes,
            extra_scopes: c.extraScopes,
            refused_broader: c.refusedBroader,
          })),
        }
      : {}),
    // Forwarded as the connect kickoff's `scopes`, so one consent covers the selection.
    ...(connectFlowCodes.has(e.code) || FRESH_CONNECT_CODES.has(e.code)
      ? {
          ...(e.authKey ? { auth_key: e.authKey } : {}),
          ...(e.requiredScopes ? { required_scopes: e.requiredScopes } : {}),
        }
      : {}),
    ...(e.code === "insufficient_scopes" || e.code === "excess_scopes"
      ? {
          ...(e.remedy ? { remedy: e.remedy } : {}),
          ...(e.connectionId ? { connection_id: e.connectionId } : {}),
          ...(e.missingScopes && e.missingScopes.length > 0
            ? { missing_scopes: e.missingScopes }
            : {}),
          ...(e.extraScopes ? { extra_scopes: e.extraScopes } : {}),
          ...(e.ownedByActor !== undefined ? { owned_by_actor: e.ownedByActor } : {}),
        }
      : {}),
    ...(e.code === "auth_serves_no_selected_tool" && e.connectionId
      ? { connection_id: e.connectionId }
      : {}),
    ...(e.code === "needs_reconnection"
      ? {
          ...(e.remedy ? { remedy: e.remedy } : {}),
          ...(e.connectionId ? { connection_id: e.connectionId } : {}),
          ...(e.ownedByActor !== undefined ? { owned_by_actor: e.ownedByActor } : {}),
        }
      : {}),
    // AFPS §4.1: the dep's `auth_key` and, on a mismatch, the auths the actor's rows use.
    ...(e.code === "auth_key_mismatch" ||
    e.code === "auth_key_serves_no_selected_tool" ||
    e.code === "auth_key_on_unauthenticated_integration"
      ? {
          ...(e.requiredAuthKey ? { required_auth_key: e.requiredAuthKey } : {}),
          ...(e.availableAuthKeys && e.availableAuthKeys.length > 0
            ? { available_auth_keys: e.availableAuthKeys }
            : {}),
        }
      : {}),
  };
}

const TITLE_BY_CODE: Record<ResolutionItem["code"], string> = {
  not_connected: "Integration Not Connected",
  needs_reconnection: "Needs Reconnection",
  pinned_connection_unavailable: "Pinned Connection Unavailable",
  override_connection_unavailable: "Override Connection Unavailable",
  override_outranked: "Override Outranked By Governance",
  connection_set_too_large: "Connection Set Too Large",
  must_choose_connection: "Connection Choice Required",
  insufficient_scopes: "Insufficient Permissions",
  excess_scopes: "Excess Permissions",
  auth_key_mismatch: "Connection Auth Method Mismatch",
  auth_serves_no_selected_tool: "Connection Auth Serves No Selected Tool",
  auth_key_serves_no_selected_tool: "Required Auth Exposes No Selected Tool",
  auth_key_on_unauthenticated_integration: "Integration Declares No Auth Method",
  required_integration_unbound: "Required Integration Bound To No Connection",
  integration_not_active: "Integration Not Active",
  integration_transport_unsupported: "Integration Transport Not Supported",
  integration_unbound: "Integration Bound To No Connection — Run Proceeds Without It",
  integration_served_without_connection: "Integration Served Without A Connection",
};

/**
 * The launch warning a run recorded in `integrations_unbound`, without the detail it did not keep:
 * its `message` is the code's title.
 */
export function recordedLaunchWarning(unbound: RunIntegrationUnboundWire): ResolutionFieldError {
  const { integration_package_id: integrationId, code, source } = unbound;
  return translateResolutionError({
    integrationId,
    code,
    ...(source ? { source } : {}),
    message: TITLE_BY_CODE[code],
  });
}

async function buildRequirement(
  entry: ManifestIntegrationEntry,
  manifestCache?: IntegrationManifestCache,
): Promise<IntegrationRequirement | null> {
  const res = await fetchIntegrationManifest(entry.id, manifestCache);
  if (!res.ok) return null; // Missing/invalid manifests are surfaced separately by
  //                          the run-readiness check (agent-readiness.ts); the
  //                          resolver ignores them.
  return requirementOf(entry, res.manifest);
}

export function requirementOf(
  entry: ManifestIntegrationEntry,
  manifest: IntegrationManifest,
): IntegrationRequirement {
  // The spawn resolver's own selection rule, so every integration it spawns gets a verdict.
  const effectiveTools = resolveEffectiveToolSelection(entry.tools, manifest);
  const hasSelectedTools =
    isToolsWildcard(effectiveTools) || (Array.isArray(effectiveTools) && effectiveTools.length > 0);
  return {
    integrationId: entry.id,
    manifest,
    hasSelectedTools,
    hasMandatoryAuth: manifestHasRequiredAuth(manifest),
    required: entry.required === true,
    agentTools: effectiveTools ?? [],
    agentScopes: entry.scopes ?? [],
    ...(effectiveTools !== undefined ? { effectiveTools } : {}),
    ...(entry.auth_key !== undefined ? { requiredAuthKey: entry.auth_key } : {}),
  };
}
