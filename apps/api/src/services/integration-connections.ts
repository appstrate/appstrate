// SPDX-License-Identifier: Apache-2.0

/**
 * Integration connection layer, the write side of `/api/integrations/*`: the connection writers
 * (`integration_connections`, v2 envelope; the acquisition flows live in
 * `services/connect/*-strategy.ts`), and the lookups of the UI and the runtime resolvers. The OAuth
 * clients a connection is minted through (`integration_oauth_clients`) live in `oauth-clients.ts`,
 * which imports this module and never the reverse; client provisioning at connect time lives in
 * `integration-oauth-provisioning.ts`.
 */

import {
  and,
  arrayContains,
  arrayOverlaps,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { MAX_REQUIRED_SCOPES, sanitiseRequiredScopes } from "@appstrate/core/www-authenticate";
import { settleReconnectionNotices, settleScopeRequestNotices } from "./state/notifications.ts";
import { settleRecipients } from "./connection-requests.ts";
import { recordRunScopeRequest } from "./state/runs.ts";
import {
  spacePackages,
  integrationConnections,
  integrationOauthClients,
  spaceIntegrationDefaults,
  integrationPins,
  orgIntegrationDefaults,
  orgIntegrationPins,
  orgPackageSettings,
  packages,
  schedules,
  spaces,
  type ScheduleDisabledReason,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope, decryptCredentialsToStringMap } from "@appstrate/connect";
import type { CredentialDeathCause } from "@appstrate/core/sidecar-types";
import {
  announceCredentialNeedsReconnection,
  announceRequestedScopes,
} from "./credential-reconnection.ts";
import {
  isActiveHere,
  placedSql,
  placementRowJoin,
  placementVia,
  type PlacementVia,
} from "./package-activation.ts";
import { reachesHereFor } from "./package-placement.ts";
import {
  orgSettingsJoin,
  readPackageSettingLayers,
  userConnectionsBlockedBy,
  type BlockLifts,
} from "./package-settings.ts";
import { isUuid, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { inIds } from "../lib/sql-lists.ts";
import { clientInOrg, spacesClientsReach } from "./oauth-client-reach.ts";
import { nextScheduleVersion } from "../lib/schedule-version.ts";
import { logger } from "../lib/logger.ts";
import { decryptForDisplay, KEY_UNAVAILABLE } from "../lib/stored-credential.ts";
import {
  ApiError,
  notFound,
  conflict,
  invalidRequest,
  forbidden,
  type ResolutionFieldError,
} from "../lib/errors.ts";
import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { proxyProblem } from "../lib/proxy-status.ts";
import {
  evaluateJsonPath,
  JsonPathSyntaxError,
  parseJsonPath,
} from "@appstrate/afps-shared/jsonpath";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import { actorFromIds, actorInsert, actorFilter, actorOwns } from "../lib/actor.ts";
import {
  connectionActions,
  meConnectionAuthorityFilter,
  OLDEST_FIRST,
  ownRowInSpace,
  ownUsableInSpace,
  sharedInto,
  usableByAnyUserInSpace,
  usableByItsOwnerIn,
  usableInSpace,
  type ConnectionCaller,
} from "./connection-reach.ts";
import { shareableSpaces } from "./connection-shares.ts";
import { lastConnectionCallAt } from "./connection-calls.ts";
import { orgPinCovers, orgPinInForceIn } from "./admin-pins-in-force.ts";
import { lockIntegrationGovernances, teamSpaceOf } from "./governance-levels.ts";
import { orgDefaultCovers, orgDefaultInForceIn, type DefaultState } from "./defaults-in-force.ts";
import {
  authClientFlags,
  readOAuthClientRegistrations,
  reconnectableIn,
} from "./reconnect-methods.ts";
import {
  boundSpacesOf,
  reconnectScopeAllows,
  type ConnectionPrincipal,
} from "../lib/connection-principal.ts";
import type { OrgRole } from "@appstrate/core/permissions";
import { readReconnectTarget } from "./integration-scope-resolver.ts";
import {
  getPackageDisplayName,
  notEphemeralFilter,
  orgOrSystemFilter,
} from "../lib/package-helpers.ts";
import { integrationCallbackUrl } from "../lib/integration-callback-url.ts";
import { CONNECTION_LABEL_MAX, toMintedLabel } from "../lib/connection-label.ts";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import type { Actor } from "@appstrate/connect";
import {
  appstrateAuthRequired,
  defaultConnectionScopes,
  PLACEHOLDER_ACCOUNT_ID,
  displayAccountId,
  allowsUndeclaredTools,
  isUnauthenticatedIntegration,
  isConnectionOptional,
  declaredConnectionRequirement,
  partitionScopesByAuthCatalog,
  readDefaultTools,
  type ConnectionCandidate,
  type ConnectionOverrides,
  type IntegrationSourceKind,
  type ConnectionResolutionError,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { ConnectionReach } from "@appstrate/shared-types";
import { loadEffectiveToolCatalog, type EffectiveToolEntry } from "./integration-tool-catalog.ts";
import type { ToolSnapshot } from "./integration-tool-snapshot-reads.ts";
import type { ConnectionVariables } from "./connect/connection-variables.ts";
import { connectionVariablesOf, sameConnectionVariables } from "../lib/connection-identity.ts";
import { resolveConnectionOwnerNames } from "./integration-connection-owner-names.ts";
import {
  disableSchedules,
  isForeignNaming,
  overridesName,
  scheduleActorIs,
  scheduleOverridesName,
  schedulesNamingAny,
} from "./schedules-naming-connection.ts";
import {
  disableSchedulesLeftUnnamedByLayers,
  pinLayer,
  schedulesLayersMayName,
} from "./schedules-named-by-layer.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import {
  actorIdentityOf,
  candidateOf,
  proxyRequirement,
  resolveConnections,
  toLaunchOverrides,
  translateResolutionError,
} from "./integration-connection-resolver.ts";
import { listSpaceDefaultsForResolver } from "./space-integration-defaults-service.ts";
import { requireRunBoundMember } from "../lib/run-bound-connection.ts";
import { sourceKindOrNone, type AfpsManifestAuth } from "./integration-manifest-helpers.ts";
import type { IntegrationAuthStatus } from "@appstrate/shared-types";
import {
  readIntegrationManifestForConnect,
  readIntegrationManifestForProxy,
  governingIntegrationManifest,
  readPublishedIntegrationManifests,
} from "./integration-service.ts";
import { assertSpaceInScope } from "./space-lookup.ts";
import { recordAudit, trackAudit } from "./audit.ts";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export type { IntegrationConnection as IntegrationConnectionSummary } from "@appstrate/shared-types";

import type {
  GovernanceLevel,
  IntegrationConnection as IntegrationConnectionSummary,
} from "@appstrate/shared-types";

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

export function lookupAuth(
  manifest: IntegrationManifest,
  authKey: string,
): NonNullable<IntegrationManifest["auths"]>[string] {
  const auths = manifest.auths ?? {};
  const auth = auths[authKey];
  if (!auth) {
    throw notFound(`Integration '${manifest.name}' has no auth '${authKey}'`);
  }
  return auth;
}

/** The manifest connecting reads and its published version ({@link readIntegrationManifestForConnect}), or a 404. */
async function loadConnectManifestOrThrow(
  scope: SpaceScope | OrgScope,
  packageId: string,
): Promise<{ manifest: IntegrationManifest; version: string | null }> {
  const read = await readIntegrationManifestForConnect(scope, packageId);
  if (read.ok) return { manifest: read.manifest, version: read.version };
  throw notFound(
    read.reason === "no_usable_version"
      ? `Integration '${packageId}' has no usable published version to connect through: publish one`
      : `Integration '${packageId}' not found in this organization`,
  );
}

/** The manifest connecting reads ({@link readIntegrationManifestForConnect}), or a 404. */
export async function loadManifestOrThrow(
  scope: SpaceScope | OrgScope,
  packageId: string,
): Promise<IntegrationManifest> {
  return (await loadConnectManifestOrThrow(scope, packageId)).manifest;
}

// ─────────────────────────────────────────────
// Cross-service helpers (shared with the credentials + spawn resolvers)
// ─────────────────────────────────────────────

/** What every credential and spawn resolver reads of a connection row (`id`: refresh write-back). */
interface ActorConnectionRow {
  id: string;
  /** The row's organization, whose client refresh resolves (`client_ref`), and its space (`null`: org scope). */
  orgId: string;
  spaceId: string | null;
  credentialsEncrypted: string;
  expiresAt: Date | null;
  scopesGranted: string[];
  /** The minting client's flat id, so refresh uses the same credentials; `null` for non-oauth2. */
  clientRef: string | null;
  refreshFailureCount: number;
  /** Read with `credentialsEncrypted`: the upstream that credential is for. */
  variables: ConnectionVariables;
  oauthResource: string | null;
}

/** Spawn-side row: its `authKey` picks the auth's `delivery` declaration. */
export interface ResolvedConnectionRow extends ActorConnectionRow {
  authKey: string;
  /** {@link credentialRevision} of `credentialsEncrypted`, read in the same statement. */
  credentialRevision: string;
}

/** The connection a reconnect targets, read once at the door ({@link readReconnectTarget}). */
export interface ReconnectTarget {
  id: string;
  /** `null`: an org-scoped row, which a credential bound to spaces does not reconnect. */
  spaceId: string | null;
  scopesGranted: string[];
}

/**
 * Authorize a credential write before the interactive, direct or run-offered connect flow starts.
 * An existing connection must be the caller's own in the requested scope. Only a creation is
 * subject to the block of each level the writer does not lift.
 */
export async function connectTarget(
  input: { spaceId: string; integrationId: string; authKey: string; connectionId?: string },
  writer: { actor: Actor; delegated: boolean; lifts: BlockLifts },
): Promise<ReconnectTarget | null> {
  if (input.connectionId) {
    const target = await readReconnectTarget({
      ...input,
      connectionId: input.connectionId,
      actor: writer.actor,
    });
    if (!target) throw notFound("Connection not found");
    assertDelegatedReconnect(writer.delegated, target.spaceId, input.spaceId);
    return target;
  }
  const blockedBy = await userConnectionsBlockedBy(
    input.spaceId,
    input.integrationId,
    writer.lifts,
  );
  if (blockedBy) {
    throw new ApiError({
      status: 403,
      code: "connection_blocked_by_admin",
      title: "Connection Blocked by Admin",
      detail: `Creation of personal connections to '${input.integrationId}' is disabled ${blockedBy === "space" ? "by an admin of this space" : "by the organization, in every space"}. Use the shared connection instead.`,
    });
  }
  return null;
}

/**
 * A bound credential (API key, third-party token, a person's credential carrying a space allowlist)
 * reconnects only a row scoped to the space it acts in. Asked at the door and again under the write's row lock.
 */
function assertDelegatedReconnect(
  delegated: boolean | undefined,
  rowSpaceId: string | null,
  spaceId: string,
): void {
  if (!reconnectScopeAllows(delegated, rowSpaceId, spaceId)) {
    throw forbidden(
      "A credential bound to spaces cannot reconnect a connection serving the whole organization: its owner reconnects it from their own session",
    );
  }
}

/** The client does not reach `spaceIds`, or with none, the team spaces to come `unreached` names. */
function clientReachTooNarrow(
  clientRef: string,
  spaceIds: readonly string[],
  unreached = "every space named (space_ids)",
): ApiError {
  return new ApiError({
    status: 409,
    code: "client_reach_too_narrow",
    title: "OAuth Client Reach Too Narrow",
    detail: `OAuth client '${clientRef}' does not reach ${unreached}: widen the client's access first, or use another client.`,
    extensions: { space_ids: [...spaceIds] },
  });
}

/**
 * {@link loadAccessibleConnectionById}'s reach: the connection, of `integrationId`, in the
 * space, the actor's own or shared.
 */
function reachableConnection(
  connectionId: string,
  integrationId: string,
  context: { spaceId: string; actor: Actor },
): SQL {
  return and(
    eq(integrationConnections.id, connectionId),
    eq(integrationConnections.integrationId, integrationId),
    usableInSpace(context.spaceId, context.actor),
  )!;
}

/**
 * Short, non-reversible digest of the stored ciphertext: any credential write changes it, so a
 * caller holding a superseded credential can say which one it holds without seeing the current one.
 */
export const credentialRevision = sql<string>`left(encode(sha256(convert_to(${integrationConnections.credentialsEncrypted}, 'UTF8')), 'hex'), 16)`;

/**
 * A connection by id, in the space, within the actor's reach (own or shared): the spawn and
 * live-credential resolvers' run-bound load. `integrationId` is a required filter: the id is
 * caller-supplied on some paths, and without it integration B's credentials could be injected
 * under A's manifest and `authorized_uris`. `expectedAuthKey` narrows to a pinned auth (`null`:
 * the row's own is authoritative).
 */
export async function loadAccessibleConnectionById(
  connectionId: string,
  integrationId: string,
  expectedAuthKey: string | null,
  context: { spaceId: string; actor: Actor },
): Promise<ResolvedConnectionRow | null> {
  const [row] = await db
    .select({
      id: integrationConnections.id,
      orgId: integrationConnections.orgId,
      spaceId: integrationConnections.spaceId,
      integrationId: integrationConnections.integrationId,
      authKey: integrationConnections.authKey,
      credentialsEncrypted: integrationConnections.credentialsEncrypted,
      credentialRevision,
      expiresAt: integrationConnections.expiresAt,
      scopesGranted: integrationConnections.scopesGranted,
      clientRef: integrationConnections.clientRef,
      refreshFailureCount: integrationConnections.refreshFailureCount,
      variables: integrationConnections.variables,
      oauthResource: integrationConnections.oauthResource,
    })
    .from(integrationConnections)
    .where(
      and(
        reachableConnection(connectionId, integrationId, context),
        ...(expectedAuthKey !== null ? [eq(integrationConnections.authKey, expectedAuthKey)] : []),
      ),
    )
    .limit(1);
  if (!row) return null;

  // Defence in depth: the WHERE already binds the row; a mismatch means the query drifted.
  if (
    row.integrationId !== integrationId ||
    (expectedAuthKey !== null && row.authKey !== expectedAuthKey)
  ) {
    throw forbidden(
      `Connection '${connectionId}' does not belong to integration '${integrationId}'` +
        (expectedAuthKey !== null ? ` auth '${expectedAuthKey}'` : ""),
    );
  }
  const { integrationId: _integrationId, variables, ...resolved } = row;
  return { ...resolved, variables: connectionVariablesOf(variables) };
}

/** The `X-Run-Id` run; `boundSet` re-checks it on every selection, the 401 refresh included. */
export interface RunBoundSelection {
  id: string;
  boundSet: () => Promise<readonly { connectionId: string }[]>;
}

export type ProxyReach = "own" | "usable";

/**
 * What a caller outside a run may reach, for a verdict that reaches no credential: a
 * {@link ProxyReach}, `closed` when the space closes the credential proxy outside a run, `null`
 * without either proxy permission (`reachOutsideRunIfPermitted`).
 */
export type ReachOutsideRun = ProxyReach | "closed" | null;

/**
 * How a caller names a connection: the credential proxy's `X-Connection-Id` header, or a
 * `connection_id` field (`/api/credential-proxy/tools*`, the server sync). A refusal about the
 * named connection speaks of it the way the caller wrote it.
 */
export type ConnectionNaming = "X-Connection-Id" | "connection_id";

/** The `param` and the wording of a refusal about the connection a caller names. */
export function connectionParam(naming: ConnectionNaming = "X-Connection-Id"): {
  param: ConnectionNaming;
  label: string;
  remedy: string;
} {
  return naming === "connection_id"
    ? { param: naming, label: "`connection_id`", remedy: "name one in `connection_id`" }
    : { param: naming, label: naming, remedy: "name one with the X-Connection-Id header" };
}

/** What a proxy call selects from: a run's bound set, or the caller's reach outside a run. */
type ProxySelectionPath =
  { run: RunBoundSelection; reach?: never } | { reach: ProxyReach; run?: never };

type ConnectionSelectionContext = {
  spaceId: string;
  actor: Actor;
  /**
   * The space's defaults in force, when the caller already read them (the detail's verdict): outside a
   * run they are then not read again. Never mutated.
   */
  spaceDefaults?: Record<string, DefaultState>;
  /** The tool the call runs, when it names one: the selection then serves it (`proxyRequirement`). */
  tool?: string;
  /** How the caller names a connection; the header when omitted. */
  naming?: ConnectionNaming;
} & ProxySelectionPath;

/**
 * The credential proxy's connection of `packageId`. Under a run, a member of its bound set, a
 * colleague's shared row included: the kickoff applied every layer. Outside a run, one of the
 * rows in reach: `usable` walks the cascade, pins aside — under an ENFORCED org default a named
 * id must be one of its members and is picked alone (the resolver would bind the imposed set
 * whole), an unnamed call binds the default; under `own` no org default applies, and an
 * integration an enforced one governs answers `call_permission_required`. `null` when nothing
 * answers, as for an id out of reach (a colleague's row or none). The pick passes health checks,
 * and serves `context.tool` when the call names one: a row short of its scopes or on an auth that
 * does not serve it answers `insufficient_scopes` or `auth_serves_no_selected_tool`.
 */
export async function selectAccessibleConnection(
  packageId: string,
  manifest: IntegrationManifest,
  namedConnectionId: string | null,
  context: ConnectionSelectionContext,
): Promise<ResolvedConnectionRow | null> {
  return (await selectConnection(packageId, manifest, namedConnectionId, context)).row;
}

/**
 * {@link selectAccessibleConnection}'s selection, with the resolver's `not_connected` item when
 * nothing answers for that reason: the auth and scopes a connect flow would target.
 * `servedWithoutConnection`: the resolver serves an optional connection without a credential.
 */
export type ConnectionSelection =
  | {
      row: ResolvedConnectionRow | null;
      notConnected?: ResolutionFieldError;
      servedWithoutConnection?: false;
    }
  | { row: null; notConnected: ResolutionFieldError; servedWithoutConnection: true };

/** {@link ConnectionSelection} of a proxy call: the selection {@link selectAccessibleConnection} makes. */
export async function selectConnection(
  packageId: string,
  manifest: IntegrationManifest,
  namedConnectionId: string | null,
  context: ConnectionSelectionContext,
): Promise<ConnectionSelection> {
  let named = namedConnectionId?.toLowerCase() ?? null;
  const identity = actorIdentityOf(context.actor);
  const candidatesOf = (set: readonly SelectableRow[]) =>
    set.map((r) => candidateOf(identity, r, []));
  const { run, reach } = context;
  const param = connectionParam(context.naming);
  let rows: SelectableRow[];
  // A run's bound set passed governance at kickoff, and the `own` reach skips every layer.
  let defaults: Record<string, DefaultState> | null = null;
  if (run) {
    const bound = await run.boundSet();
    if (named) {
      requireRunBoundMember({
        runId: run.id,
        packageId,
        connectionId: named,
        bound,
        param: param.param,
      });
    } else if (bound.length === 1) {
      named = bound[0]!.connectionId;
    } else if (bound.length === 0) {
      return { row: null };
    }
    rows = await listReachableConnections(context, "usable", [packageId]);
    if (!named) {
      const ids = new Set(bound.map((m) => m.connectionId));
      throw mustChoose(
        packageId,
        candidatesOf(rows.filter((r) => ids.has(r.id))),
        `Run '${run.id}' bound several connections`,
        param.remedy,
      );
    }
  } else {
    // A copy: the named-member branch below removes this integration's entry.
    const spaceDefaults = context.spaceDefaults
      ? { ...context.spaceDefaults }
      : await listSpaceDefaultsForResolver(context.spaceId);
    const spaceDefault = spaceDefaults[packageId];
    const enforcedIds = spaceDefault?.enforce ? spaceDefault.connectionIds : null;
    if (reach === "usable") {
      if (named && enforcedIds) {
        if (!enforcedIds.includes(named)) {
          throw proxyProblem(
            "connection_not_in_org_default",
            `${param.label} names a connection outside the enforced org default of '${packageId}', ` +
              `which binds every call in this space: name one of its members, or none.`,
            param.param,
          );
        }
        // The named member alone: the resolver would bind the imposed set whole.
        delete spaceDefaults[packageId];
      }
      defaults = spaceDefaults;
    } else if (enforcedIds) {
      throw proxyProblem(
        "call_permission_required",
        `Integration '${packageId}' is governed by an enforced org default in this space: it is ` +
          `reached by a caller holding credential-proxy:call, or through an agent run the ` +
          `platform executes.`,
      );
    }
    rows = await listReachableConnections(context, reach, [packageId]);
  }

  const { resolved, errors, servedWithoutConnection } = resolveConnections({
    requirements: [proxyRequirement(packageId, manifest, context.tool)],
    accessibleConnections: rows,
    pins: [],
    spaceDefaults: defaults,
    launchOverrides: toLaunchOverrides(named ? { [packageId]: [named] } : null, "run_override"),
    ...identity,
  });
  const error = errors[0];
  if (error?.code === "not_connected") {
    return { row: null, notConnected: translateResolutionError(error) };
  }
  if (error?.code === "override_connection_unavailable") return { row: null };
  if (error?.code === "must_choose_connection") {
    const candidates = error.candidateConnections ?? [];
    const reason = candidates.some((c) => c.ownedByActor)
      ? "No single connection applies"
      : "Only connections shared by other members exist";
    throw mustChoose(packageId, candidates, reason, param.remedy);
  }
  if (error) throw resolutionConflict(error);
  const anonymous = servedWithoutConnection[0];
  if (anonymous) {
    return {
      row: null,
      notConnected: translateResolutionError(anonymous),
      servedWithoutConnection: true,
    };
  }

  const set = resolved[packageId]!.map((m) => rows.find((r) => r.id === m.connectionId)!);
  if (set.length === 1) return { row: toResolvedRow(set[0]!) };
  throw mustChoose(
    packageId,
    candidatesOf(set),
    "The org default holds several connections",
    param.remedy,
  );
}

/**
 * The connection an unnamed credential-proxy call outside a run gets for the caller, as one status:
 * {@link selectAccessibleConnection}'s outcome under `reach`, judged against `manifest` — the one
 * the integration detail serves (its latest published version, else the draft while none is), which
 * the proxy authorizes against. Only a connection visible on the detail may be named; `active` reports the
 * other condition the proxy checks.
 *
 *   - `ready`: one connection binds and passes its health checks.
 *   - `must_choose`: several apply (or only colleagues' shared ones); a call names one.
 *   - `needs_reconnection`: the bound connection must be reconnected.
 *   - `none`: no connection in reach.
 *   - `optional`: nothing in reach of an optional connection: a call goes without a credential.
 *   - `not_permitted`: no proxy permission, or `call_permission_required` (an enforced org
 *     default, and only `credential-proxy:call-own`).
 *   - `default_unavailable`: the org default cannot bind (a member gone or off-auth, an empty set,
 *     a set too large); pins never apply outside a run.
 *   - `unusable`: `insufficient_scopes`, `auth_serves_no_selected_tool`, or another refusal (logged).
 *   - `proxy_closed`: the space closes the credential proxy outside a run, whatever the caller's
 *     role: only a run reaches its connections.
 *   - `not_published`: the integration has no published version, which the proxy answers 404
 *     (`readIntegrationManifestForProxy`); it outranks every other status, since no call can
 *     succeed. A saved draft is read by the detail, never by the proxy.
 *
 * `imposed`: an enforced org default governs the integration here — the space's admins decide.
 */
export type ProxyConnectionStatus =
  | "ready"
  | "must_choose"
  | "needs_reconnection"
  | "none"
  | "optional"
  | "not_permitted"
  | "default_unavailable"
  | "unusable"
  | "proxy_closed"
  | "not_required"
  | "not_published";

async function proxyConnectionVerdict(
  packageId: string,
  manifest: IntegrationManifest,
  context: { orgId: string; spaceId: string; actor: Actor; reach: ReachOutsideRun },
  auths: IntegrationAuthStatus[],
): Promise<{ status: ProxyConnectionStatus; imposed: boolean; connection_id?: string }> {
  // Read once, for `imposed` and for the selection.
  const spaceDefaults = await listSpaceDefaultsForResolver(context.spaceId);
  const proxyRead = await readIntegrationManifestForProxy(packageId, context.orgId, null);
  if (!proxyRead.ok && proxyRead.failure.kind === "not_published") {
    return { status: "not_published", imposed: spaceDefaults[packageId]?.enforce === true };
  }
  const { status, imposed, connectionId } = await proxyConnectionOutcome(packageId, manifest, {
    ...context,
    spaceDefaults,
  });
  const visible =
    connectionId && auths.some((auth) => auth.connections.some((c) => c.id === connectionId));
  return { status, imposed, ...(visible ? { connection_id: connectionId } : {}) };
}

/**
 * {@link proxyConnectionVerdict}, and the selection's item behind a refusal (`refusal`): the
 * `not_connected` item of `none`, else the first item of the refusal, as a run launch's 409
 * carries it.
 */
async function proxyConnectionOutcome(
  packageId: string,
  manifest: IntegrationManifest,
  context: {
    spaceId: string;
    actor: Actor;
    reach: ReachOutsideRun;
    spaceDefaults: Record<string, DefaultState>;
  },
): Promise<{
  status: ProxyConnectionStatus;
  imposed: boolean;
  connectionId?: string;
  refusal?: ResolutionFieldError;
}> {
  const { spaceDefaults, reach } = context;
  const imposed = spaceDefaults[packageId]?.enforce === true;
  if (isUnauthenticatedIntegration(manifest)) return { status: "not_required", imposed };
  // The proxy route admits neither: nothing is selected for such a caller.
  if (reach === null) return { status: "not_permitted", imposed };
  if (reach === "closed") return { status: "proxy_closed", imposed };
  const selection = { spaceId: context.spaceId, actor: context.actor, reach, spaceDefaults };
  return selectConnection(packageId, manifest, null, selection).then(
    ({ row, notConnected, servedWithoutConnection }) =>
      row
        ? { status: "ready" as const, imposed, connectionId: row.id }
        : {
            status: servedWithoutConnection ? ("optional" as const) : ("none" as const),
            imposed,
            ...(notConnected ? { refusal: notConnected } : {}),
          },
    (err: unknown) => {
      if (!(err instanceof ApiError)) throw err;
      const refusal = err.fieldErrors?.[0] as ResolutionFieldError | undefined;
      return {
        status: refusalStatus(packageId, err.code),
        imposed,
        ...(refusal ? { refusal } : {}),
      };
    },
  );
}

/** The {@link ProxyConnectionStatus} of a selection refusal's `code`. */
function refusalStatus(packageId: string, code: string): ProxyConnectionStatus {
  switch (code) {
    case "must_choose_connection":
      return "must_choose";
    case "needs_reconnection":
      return "needs_reconnection";
    case "call_permission_required":
      return "not_permitted";
    case "pinned_connection_unavailable":
    case "required_integration_unbound":
    case "connection_set_too_large":
      return "default_unavailable";
    case "insufficient_scopes":
    case "auth_serves_no_selected_tool":
      return "unusable";
    default:
      logger.warn("proxy connection verdict: unmapped selection refusal", { packageId, code });
      return "unusable";
  }
}

/** An integration active in the space, with the verdict of an unnamed proxy call outside a run. */
export interface IntegrationProxyVerdict {
  integrationId: string;
  manifest: IntegrationManifest;
  status: ProxyConnectionStatus;
  imposed: boolean;
  refusal?: ResolutionFieldError;
}

/**
 * {@link proxyConnectionVerdict} of each integration of `manifests` (the manifest the proxy
 * authorizes against, by id), with its refusal item ({@link proxyConnectionOutcome}); the org
 * defaults are read once.
 */
export async function proxyConnectionVerdicts(
  manifests: ReadonlyMap<string, IntegrationManifest>,
  context: { spaceId: string; actor: Actor; reach: ReachOutsideRun },
): Promise<IntegrationProxyVerdict[]> {
  const spaceDefaults = await listSpaceDefaultsForResolver(context.spaceId);
  return mapWithConcurrency([...manifests], VERDICT_CONCURRENCY, async ([id, manifest]) => ({
    integrationId: id,
    manifest,
    ...(await proxyConnectionOutcome(id, manifest, { ...context, spaceDefaults })),
  }));
}

/** Integrations judged at once by {@link proxyConnectionVerdicts}: a few queries each. */
const VERDICT_CONCURRENCY = 8;

/**
 * The rows the actor reaches in `spaceId`, {@link OLDEST_FIRST}: under `usable` what it may bind
 * there ({@link usableInSpace}), under `own` its own ({@link ownUsableInSpace}); of
 * `integrationIds` when given, of every integration otherwise.
 */
export async function listReachableConnections(
  context: { spaceId: string; actor: Actor; principal?: ConnectionPrincipal },
  reach: ProxyReach,
  integrationIds?: string[],
): Promise<SelectableRow[]> {
  if (integrationIds?.length === 0) return [];
  const inReach = reach === "own" ? ownUsableInSpace : usableInSpace;
  return loadSelectableRows(
    and(
      integrationIds === undefined
        ? undefined
        : inArray(integrationConnections.integrationId, integrationIds),
      inReach(context.spaceId, context.actor),
      context.principal && meConnectionAuthorityFilter(context.principal),
    ),
  );
}

/**
 * Of `userIds`, those whose usable connections in `spaceId` include `connectionId`: everyone when
 * it is shared into the space, else its owner when the space lets the owner bind it. One query.
 */
export async function usersReachingConnection(
  spaceId: string,
  connectionId: string,
  userIds: readonly string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const [row] = await db
    .select({ userId: integrationConnections.userId, shared: sql<boolean>`${sharedInto(spaceId)}` })
    .from(integrationConnections)
    .where(
      and(eq(integrationConnections.id, connectionId), usableByAnyUserInSpace(spaceId, userIds)),
    );
  if (!row) return [];
  return row.shared ? [...userIds] : userIds.filter((id) => id === row.userId);
}

function loadSelectableRows(where: SQL | undefined) {
  return db
    .select({ ...getTableColumns(integrationConnections), credentialRevision })
    .from(integrationConnections)
    .where(where)
    .orderBy(...OLDEST_FIRST);
}

type SelectableRow = Awaited<ReturnType<typeof loadSelectableRows>>[number];

function toResolvedRow(row: SelectableRow): ResolvedConnectionRow {
  const {
    id,
    orgId,
    spaceId,
    authKey,
    credentialsEncrypted,
    credentialRevision,
    expiresAt,
    scopesGranted,
    clientRef,
    refreshFailureCount,
    variables,
    oauthResource,
  } = row;
  return {
    id,
    orgId,
    spaceId,
    authKey,
    credentialsEncrypted,
    credentialRevision,
    expiresAt,
    scopesGranted,
    clientRef,
    refreshFailureCount,
    variables: connectionVariablesOf(variables),
    oauthResource,
  };
}

function mustChoose(
  packageId: string,
  candidateConnections: ConnectionCandidate[],
  reason: string,
  remedy: string,
): ApiError {
  return resolutionConflict({
    integrationId: packageId,
    code: "must_choose_connection",
    message: `${reason} for '${packageId}' — ${remedy}.`,
    candidateConnections,
  });
}

function resolutionConflict(error: ConnectionResolutionError): ApiError {
  const item = translateResolutionError(error);
  return new ApiError({
    status: 409,
    code: error.code,
    title: item.title ?? "Conflict",
    detail: item.message,
    errors: [item],
  });
}

/** An integration's activation in a space. */
interface IntegrationActivation {
  active: boolean;
  /** Why the integration is placed in the space (`placementVia`); `null`: it is not placed there. */
  via: PlacementVia | null;
  /** The space's own block of members' own connections. */
  blockUserConnections: boolean;
  /** The organization's block, which holds in every space. */
  organizationBlocksUserConnections: boolean;
}

/**
 * The activation of each integration of `packageIds` in the space, in one SELECT, by the rule
 * {@link isActiveHere} states for every package type: a `space_packages` row's `enabled` wins (a
 * deactivated system integration keeps an `enabled = false` row: the opt-out is sticky); without a
 * row, an integration bound to the runtime or reached by an offer is active and any other is
 * not. Beside it, the
 * provenance of the placement ({@link placementVia}), read off the same rows. Every requested id is
 * in the map, a package the catalogue does not hold included.
 */
export async function resolveIntegrationActivations(
  packageIds: readonly string[],
  spaceId: string,
): Promise<Map<string, IntegrationActivation>> {
  const result = new Map<string, IntegrationActivation>();
  if (packageIds.length === 0) return result;
  const rows = await db
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      packageId: spacePackages.packageId,
      enabled: spacePackages.enabled,
      placedByOffer: spacePackages.placedByOffer,
      blockUserConnections: spacePackages.blockUserConnections,
      organizationBlocks: orgPackageSettings.blockUserConnections,
    })
    .from(packages)
    .innerJoin(spaces, eq(spaces.id, spaceId))
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaceId))
    .leftJoin(orgPackageSettings, orgSettingsJoin(packages.id, spaces.orgId))
    .where(inArray(packages.id, packageIds as string[]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const offered = (await reachesHereFor(packageIds, [spaceId])).get(spaceId) ?? new Set<string>();
  for (const id of packageIds) {
    const found = byId.get(id);
    const pkg = {
      id,
      type: found?.type ?? "integration",
      source: found?.source ?? null,
      homeSpaceId: found?.homeSpaceId ?? null,
      offerReachesHere: offered.has(id),
    };
    const row = found?.packageId
      ? { enabled: found.enabled!, placedByOffer: found.placedByOffer! }
      : undefined;
    result.set(id, {
      active: isActiveHere(pkg, spaceId, row),
      via: placementVia(pkg, spaceId, row),
      blockUserConnections: found?.blockUserConnections === true,
      organizationBlocksUserConnections: found?.organizationBlocks === true,
    });
  }
  return result;
}

/** Whether the integration is active in the space ({@link resolveIntegrationActivations}). */
export async function isIntegrationActive(packageId: string, spaceId: string): Promise<boolean> {
  const map = await resolveIntegrationActivations([packageId], spaceId);
  return map.get(packageId)!.active;
}

/** The active subset of `packageIds` ({@link resolveIntegrationActivations}). */
export async function listActiveIntegrationIds(
  packageIds: readonly string[],
  spaceId: string,
): Promise<Set<string>> {
  const map = await resolveIntegrationActivations(packageIds, spaceId);
  const active = new Set<string>();
  for (const [id, activation] of map) {
    if (activation.active) active.add(id);
  }
  return active;
}

/** Throw `notFound` unless the integration is active in the space. */
export async function assertIntegrationActive(packageId: string, spaceId: string): Promise<void> {
  if (!(await isIntegrationActive(packageId, spaceId))) {
    throw notFound(`Integration '${packageId}' is not active in this space`);
  }
}

// ─────────────────────────────────────────────
// Identity extraction
// ─────────────────────────────────────────────

/**
 * Apply the AFPS `identity_claims` JSONPaths to a source (an unsupported path is `invalid_config`).
 * `identityLabel`: the `account_id` claim, else `email`/`account_email`, the readable identity a
 * new connection is named after. `accountId`: that identity, else the opaque `sub` (it keys the
 * account but names nothing), else `"default"`.
 */
export function extractIdentity(
  manifest: IntegrationManifest,
  authKey: string,
  source: Record<string, unknown>,
): {
  accountId: string;
  identityLabel: string | undefined;
  identityClaims: Record<string, unknown>;
} {
  const auth = lookupAuth(manifest, authKey) as AfpsManifestAuth;
  const mapping = auth.identity_claims ?? {};
  const claims: Record<string, unknown> = {};
  for (const [outKey, path] of Object.entries(mapping)) {
    const value = evaluateIdentityPath(source, path, authKey, outKey);
    if (value !== undefined) claims[outKey] = value;
  }
  const identityLabel =
    (typeof claims.account_id === "string" && claims.account_id) ||
    (typeof source.email === "string" && source.email) ||
    (typeof source.account_email === "string" && source.account_email) ||
    undefined;
  const accountId =
    identityLabel || (typeof source.sub === "string" && source.sub) || PLACEHOLDER_ACCOUNT_ID;
  return { accountId, identityLabel, identityClaims: claims };
}

function evaluateIdentityPath(
  source: Record<string, unknown>,
  path: string,
  authKey: string,
  claim: string,
): unknown {
  try {
    return evaluateJsonPath(source, path);
  } catch (err) {
    if (!(err instanceof JsonPathSyntaxError)) throw err;
    throw new ApiError({
      status: 400,
      code: "invalid_config",
      title: "Invalid Integration Manifest",
      detail: `auths.${authKey}.identity_claims.${claim}: ${err.message}`,
      cause: err,
    });
  }
}

/**
 * AFPS §7.4: every `required_identity_claims` (OIDC claim names) must be non-empty in the bag keyed
 * by AFPS keys — through any AFPS key whose path names it, else the bag's own key of that name
 * (login `identity_outputs` merge verbatim). One error lists them all.
 */
export function assertRequiredIdentityClaims(
  manifest: IntegrationManifest,
  authKey: string,
  identityClaims: Record<string, unknown>,
): void {
  const auth = lookupAuth(manifest, authKey) as AfpsManifestAuth;
  const required = auth.required_identity_claims;
  if (!Array.isArray(required) || required.length === 0) return;

  const mapping = auth.identity_claims ?? {};
  // OIDC claim name → the AFPS keys whose single-member path (`"$.sub"`) names it.
  const oidcToAfpsKeys = new Map<string, string[]>();
  for (const [afpsKey, path] of Object.entries(mapping)) {
    const segments = parseJsonPath(path);
    const claim = segments[0];
    if (segments.length !== 1 || typeof claim !== "string") continue;
    const list = oidcToAfpsKeys.get(claim);
    if (list) list.push(afpsKey);
    else oidcToAfpsKeys.set(claim, [afpsKey]);
  }

  const isPresent = (value: unknown): boolean =>
    value !== undefined && value !== null && value !== "";

  const missing: string[] = [];
  for (const oidcClaim of required) {
    const afpsKeys = oidcToAfpsKeys.get(oidcClaim);
    if (afpsKeys && afpsKeys.length > 0) {
      if (afpsKeys.some((k) => isPresent(identityClaims[k]))) continue;
      missing.push(oidcClaim);
      continue;
    }
    // Unmapped: a direct hit on the bag (source-keyed claims of the login engine, or no mapping).
    if (isPresent(identityClaims[oidcClaim])) continue;
    missing.push(oidcClaim);
  }

  if (missing.length === 0) return;
  const list = missing.map((n) => `'${n}'`).join(", ");
  const plural = missing.length === 1 ? "claim" : "claims";
  throw invalidRequest(
    `Integration auth requires identity ${plural} ${list} but the IdP did not return ${missing.length === 1 ? "it" : "them"}.`,
  );
}

// ─────────────────────────────────────────────
// Connection storage
// ─────────────────────────────────────────────

interface StoreConnectionInput {
  packageId: string;
  authKey: string;
  accountId: string;
  credentials: Record<string, unknown>;
  identityClaims?: Record<string, unknown>;
  scopesGranted?: string[];
  expiresAt?: Date | null;
  actor: Actor;
  /** Update this row (reconnect, scope upgrade), owner predicate applied; omitted: insert. */
  connectionId?: string;
  /** See {@link PersistCredentialInput}. */
  identityLabel?: string;
  /** Insert-only label seed when no identity was extracted (a masked API-key fingerprint). */
  labelHint?: string;
  /** The minting client's flat id, pinned so refresh resolves it; absent for non-oauth2. */
  clientRef?: string | null;
  /** See {@link PersistCredentialInput}. */
  variables?: Record<string, string> | null;
  oauthResource?: string;
  /** See {@link PersistTarget}. */
  delegated?: boolean;
}

/**
 * Where a {@link persistCredentialBundle} write lands: `insert`; `update-owned`, owner-scoped and
 * bound to (packageId, authKey); `update-by-id`, the refresh write-back, a compare-and-set on the
 * client and ciphertext it spent.
 */
export type PersistTarget =
  | {
      kind: "insert";
      scope: SpaceScope;
      actor: Actor;
      /** Written by a bound credential (API key, third-party token, a space allowlist): scoped to the space. */
      delegated?: boolean;
    }
  | {
      kind: "update-owned";
      scope: SpaceScope;
      actor: Actor;
      connectionId: string;
      /** Re-stamped into the WHERE: a mismatched `connectionId` matches no row. */
      packageId: string;
      authKey: string;
      /** A delegated credential's write: the row must be scoped to `scope.spaceId`. */
      delegated?: boolean;
    }
  | {
      kind: "update-by-id";
      connectionId: string;
      expect: { clientRef: string | null; credentialsEncrypted: string };
    };

/**
 * The credential columns of a write: `credentials` the injectable plane, `inputs` (spec §4.6) the
 * bootstrap secrets injection never reads. An UPDATE writes identity and grant only when provided:
 * the refresh write-back clobbers neither.
 */
interface PersistCredentialInput {
  credentials: Record<string, unknown>;
  /** Bootstrap secrets (login password), stored non-injectable (v2 envelope `inputs`). */
  inputs?: Record<string, unknown>;
  expiresAt?: Date | null;
  accountId?: string;
  identityClaims?: Record<string, unknown>;
  scopesGranted?: string[];
  /** Insert-only: the readable identity the new row is named after (never the opaque `sub`). */
  identityLabel?: string;
  /** Insert-only label seed (a masked secret fingerprint), after identity, before "Connexion N". */
  labelHint?: string;
  /** INSERT only — the `(packageId, authKey)` the new row belongs to. */
  packageId?: string;
  authKey?: string;
  /** The minting client (oauth2 only), on insert and reconnect; the refresh write-back omits it. */
  clientRef?: string | null;
  /** AFPS §7.12, written with the credential they were acquired with; the refresh omits it. */
  variables?: Record<string, string> | null;
  /** RFC 8707 `resource` of the oauth2 token: every acquisition writes it, the refresh leaves it. */
  oauthResource?: string;
}

/** `idx_integration_conn_owner_label`'s key; `spaceId` `null` is org scope. */
export interface ConnectionLabelKey {
  orgId: string;
  spaceId: string | null;
  integrationId: string;
  ownerId: string;
}

function labelLockKey(key: ConnectionLabelKey): string {
  return `ic_label:${key.orgId}:${key.spaceId ?? ""}:${key.integrationId}:${key.ownerId}`;
}

function labelKeyFilter(key: ConnectionLabelKey): SQL {
  const c = integrationConnections;
  return and(
    eq(c.orgId, key.orgId),
    key.spaceId === null ? isNull(c.spaceId) : eq(c.spaceId, key.spaceId),
    eq(c.integrationId, key.integrationId),
    sql`coalesce(${c.userId}, ${c.endUserId}) = ${key.ownerId}`,
  )!;
}

/** Serialise each key's label writes, in {@link labelLockKey} order: no pick between read and write. */
export async function lockLabelKeys(tx: Tx, keys: ConnectionLabelKey[]): Promise<void> {
  for (const lockKey of [...new Set(keys.map(labelLockKey))].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey})::bigint)`);
  }
}

async function takenLabels(tx: Tx, key: ConnectionLabelKey): Promise<string[]> {
  const rows = await tx
    .select({ label: integrationConnections.label })
    .from(integrationConnections)
    .where(labelKeyFilter(key));
  return rows.map((row) => row.label);
}

/** Call under {@link lockLabelKeys}. */
async function firstFreeLabel(tx: Tx, key: ConnectionLabelKey, label: string): Promise<string> {
  return dedupeLabel(label, await takenLabels(tx, key), { maxLength: CONNECTION_LABEL_MAX });
}

/**
 * Org scope: a member, not through a delegated credential. Where the row then serves is bounded by
 * its minting client's reach (`services/connection-reach.ts`), never by its own `space_id`.
 */
function writesOrgScope(target: { actor: Actor; delegated?: boolean }): boolean {
  return target.actor.type === "user" && !target.delegated;
}

/** Key-share `spaceIds`, in id order: 404 for one deleted since the write's scope was read. */
async function lockSpacesForKeyShare(tx: Tx, spaceIds: readonly string[]): Promise<void> {
  const unique = [...new Set(spaceIds)];
  if (unique.length === 0) return;
  const found = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(inIds(spaces.id, unique))
    .orderBy(asc(spaces.id))
    .for("key share");
  if (found.length < unique.length) throw notFound("Space not found");
}

/** A ref naming one of the org's own client rows: a metadata document or a system id names none. */
function ownClientRef(clientRef: string | null | undefined): clientRef is string {
  return !!clientRef && isUuid(clientRef);
}

/**
 * The global order's client-then-spaces step (`oauth-clients.ts` header) for a write stamping or
 * sharing a connection into `spaceIds`: `clientRef`'s row FOR SHARE, so its access cannot change
 * before the write commits; then the spaces, key-shared unless `lockSpaces` locks them its own
 * way; then {@link assertClientReaches} them. A ref naming none of the org's own clients is bounded
 * by nothing.
 */
export async function lockMintingClientThenSpaces(
  tx: Tx,
  orgId: string,
  clientRef: string | null | undefined,
  spaceIds: readonly string[],
  lockSpaces: () => Promise<void> = () => lockSpacesForKeyShare(tx, spaceIds),
): Promise<void> {
  await lockMintingClient(tx, orgId, clientRef);
  await lockSpaces();
  await assertClientReaches(tx, clientRef, spaceIds);
}

/**
 * Step 3 of the `oauth-clients.ts` header for a connection's minting client: `clientRef`'s row FOR
 * SHARE (404 when the org has none); a ref naming none of the org's own clients locks nothing.
 */
export async function lockMintingClient(
  tx: Tx,
  orgId: string,
  clientRef: string | null | undefined,
): Promise<void> {
  if (!ownClientRef(clientRef)) return;
  const [client] = await tx
    .select({ id: integrationOauthClients.id })
    .from(integrationOauthClients)
    .where(clientInOrg(orgId, clientRef))
    .for("share");
  if (!client) throw notFound(`OAuth client '${clientRef}' not found`);
}

/** Refuse (409 `client_reach_too_narrow`) a client of the org that does not reach every space of `spaceIds`. */
export async function assertClientReaches(
  executor: DbOrTx,
  clientRef: string | null | undefined,
  spaceIds: readonly string[],
): Promise<void> {
  if (!ownClientRef(clientRef)) return;
  const outside = await spacesOutsideReach(executor, clientRef, spaceIds);
  if (outside.length > 0) throw clientReachTooNarrow(clientRef, outside);
}

async function spacesOutsideReach(
  executor: DbOrTx,
  clientRef: string,
  spaceIds: readonly string[],
): Promise<string[]> {
  if (spaceIds.length === 0) return [];
  const reached = (await spacesClientsReach(executor, [clientRef], spaceIds)).get(clientRef) ?? [];
  return [...new Set(spaceIds)].filter((id) => !reached.includes(id));
}

interface ReconnectedConnection extends UsedConnection {
  orgId: string;
  clientRef: string | null;
}

async function loadReconnectedConnection(
  executor: DbOrTx,
  scope: SpaceScope,
  connectionId: string,
): Promise<ReconnectedConnection | null> {
  const [row] = await executor
    .select({
      id: integrationConnections.id,
      orgId: integrationConnections.orgId,
      spaceId: integrationConnections.spaceId,
      userId: integrationConnections.userId,
      endUserId: integrationConnections.endUserId,
      clientRef: integrationConnections.clientRef,
    })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.id, connectionId),
        eq(integrationConnections.orgId, scope.orgId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** A reconnect's new client must reach `spaceIds`, and be on the team axis while `orgLevel` names the row. */
export interface ReconnectClientNeeds {
  spaceIds: string[];
  orgLevel: ConnectionLock | null;
}

async function needsOf(
  executor: DbOrTx,
  spaceId: string,
  row: ReconnectedConnection,
): Promise<ReconnectClientNeeds> {
  return {
    spaceIds: [spaceId, ...(await spacesConnectionIsUsedIn(executor, row))],
    orgLevel: await orgLevelNaming(executor, row),
  };
}

/** {@link ReconnectClientNeeds} of a reconnect of `connectionId` from `scope`; `null` for no connection of the org. */
export async function reconnectClientNeeds(
  executor: DbOrTx,
  scope: SpaceScope,
  connectionId: string,
): Promise<ReconnectClientNeeds | null> {
  const row = await loadReconnectedConnection(executor, scope, connectionId);
  return row && needsOf(executor, scope.spaceId, row);
}

/** The row named at the organization level stays `sharedIntoEveryTeamSpace`, so its client too. */
export function meetsReconnectTeamAxis(
  needs: ReconnectClientNeeds,
  client: { allTeamSpaces: boolean },
): boolean {
  return !needs.orgLevel || client.allTeamSpaces;
}

/** 409 `client_reach_too_narrow` for a client of the org failing `needs`; `null` when it meets them. */
async function reconnectRefusal(
  executor: DbOrTx,
  orgId: string,
  needs: ReconnectClientNeeds,
  clientRef: string | null | undefined,
): Promise<ApiError | null> {
  if (!ownClientRef(clientRef)) return null;
  const outside = await spacesOutsideReach(executor, clientRef, needs.spaceIds);
  if (outside.length > 0) return clientReachTooNarrow(clientRef, outside);
  if (!needs.orgLevel) return null;
  const [client] = await executor
    .select({ allTeamSpaces: integrationOauthClients.allTeamSpaces })
    .from(integrationOauthClients)
    .where(clientInOrg(orgId, clientRef))
    .limit(1);
  if (!client || meetsReconnectTeamAxis(needs, client)) return null;
  const naming =
    needs.orgLevel.layer === "admin_pin" ? "an organization pin" : "the organization's default";
  return clientReachTooNarrow(
    clientRef,
    [],
    `every team space, future ones included, which ${naming} naming the connection requires`,
  );
}

async function assertReconnectClient(
  executor: DbOrTx,
  row: ReconnectedConnection,
  spaceId: string,
  clientRef: string | null | undefined,
): Promise<void> {
  const refusal = await reconnectRefusal(
    executor,
    row.orgId,
    await needsOf(executor, spaceId, row),
    clientRef,
  );
  if (refusal) throw refusal;
}

/**
 * {@link assertReconnectClient} for a reconnect of `connectionId` through `clientRef`. Asked before
 * consent; the write asks again under its locks.
 */
export async function assertReconnectClientReach(
  scope: SpaceScope,
  connectionId: string,
  clientRef: string,
): Promise<void> {
  const row = await loadReconnectedConnection(db, scope, connectionId);
  if (row) await assertReconnectClient(db, row, scope.spaceId, clientRef);
}

/** The org's own client `connectionId` of `scope`'s org was minted through; `null` for none. */
export async function connectionOwnClientRef(
  scope: SpaceScope,
  connectionId: string,
): Promise<string | null> {
  const row = await loadReconnectedConnection(db, scope, connectionId);
  return row && ownClientRef(row.clientRef) ? row.clientRef : null;
}

/** A connection row as {@link spacesConnectionsAreUsedIn} reads it. */
interface UsedConnection {
  id: string;
  spaceId: string | null;
  userId: string | null;
  endUserId: string | null;
}

/**
 * Per connection of `rows`, the spaces it is used in, in id order: its own space when scoped to
 * one, the team spaces it is shared into (`sharedInto`, its all-team-spaces axis included), and
 * the spaces where its owner's schedules or member pins name it; of those, only the spaces it
 * still reaches ({@link ownRowInSpace}): a schedule a narrowing disabled, overrides kept, names a
 * space the connection left. A space's block on member connections narrows nothing: lifted, the
 * schedule binds the row again.
 */
export async function spacesConnectionsAreUsedIn(
  executor: DbOrTx,
  rows: readonly UsedConnection[],
): Promise<Map<string, string[]>> {
  if (rows.length === 0) return new Map();
  const ids = rows.map((row) => row.id);
  const userIds = [...new Set(rows.flatMap((row) => (row.userId ? [row.userId] : [])))];
  const [shared, scheduled, pinned] = await Promise.all([
    executor
      .select({ connectionId: integrationConnections.id, spaceId: spaces.id })
      .from(integrationConnections)
      .innerJoin(spaces, eq(spaces.orgId, integrationConnections.orgId))
      .where(and(inArray(integrationConnections.id, ids), sharedInto(spaces.id))),
    executor
      .selectDistinct({
        spaceId: schedules.spaceId,
        userId: schedules.userId,
        endUserId: schedules.endUserId,
        enabled: schedules.enabled,
        connectionOverrides: schedules.connectionOverrides,
      })
      .from(schedules)
      .where(schedulesNamingAny(ids)),
    userIds.length > 0
      ? executor
          .select({
            spaceId: integrationPins.spaceId,
            userId: integrationPins.userId,
            connectionIds: integrationPins.connectionIds,
          })
          .from(integrationPins)
          .where(
            and(
              inArray(integrationPins.userId, userIds),
              arrayOverlaps(integrationPins.connectionIds, ids),
            ),
          )
      : [],
  ]);
  const candidates = new Map<string, Set<string>>();
  for (const row of rows) {
    const owner = actorFromIds(row.userId, row.endUserId)!;
    const named = new Set<string>(row.spaceId ? [row.spaceId] : []);
    for (const share of shared) if (share.connectionId === row.id) named.add(share.spaceId);
    for (const schedule of scheduled) {
      if (scheduleActorIs(schedule, owner) && overridesName(schedule.connectionOverrides, row.id))
        named.add(schedule.spaceId);
    }
    for (const pin of pinned) {
      if (pin.userId === row.userId && pin.connectionIds.includes(row.id)) named.add(pin.spaceId);
    }
    candidates.set(row.id, named);
  }
  const used = new Map<string, string[]>();
  for (const group of Map.groupBy(rows, (row) => row.userId ?? `eu:${row.endUserId}`).values()) {
    const owner = actorFromIds(group[0]!.userId, group[0]!.endUserId)!;
    const spaceIds = [...new Set(group.flatMap((row) => [...candidates.get(row.id)!]))];
    const served = await spacesWhereConnections(
      executor,
      group.map((row) => row.id),
      spaceIds,
      (spaceId) => ownRowInSpace(spaceId, owner),
    );
    for (const row of group) {
      used.set(
        row.id,
        [...candidates.get(row.id)!].filter((id) => served.get(row.id)?.includes(id)).sort(),
      );
    }
  }
  return used;
}

/**
 * Per connection of `ids`, those of `spaceIds` where `predicate` holds for it, in id order: one
 * statement, each list one bind parameter.
 */
export async function spacesWhereConnections(
  executor: DbOrTx,
  ids: readonly string[],
  spaceIds: readonly string[],
  predicate: (spaceId: SQLWrapper) => SQL,
): Promise<Map<string, string[]>> {
  if (ids.length === 0 || spaceIds.length === 0) return new Map();
  const rows = await executor
    .select({
      id: integrationConnections.id,
      spaceIds: sql<string[]>`array_agg(sw.id ORDER BY sw.id)`,
    })
    .from(integrationConnections)
    .innerJoin(
      sql`jsonb_array_elements_text(${JSON.stringify([...new Set(spaceIds)])}::jsonb) AS sw(id)`,
      predicate(sql`sw.id`),
    )
    .where(inIds(integrationConnections.id, ids))
    .groupBy(integrationConnections.id);
  return new Map(rows.map((row) => [row.id, row.spaceIds]));
}

/** {@link spacesConnectionsAreUsedIn} for one row. */
async function spacesConnectionIsUsedIn(executor: DbOrTx, row: UsedConnection): Promise<string[]> {
  return (await spacesConnectionsAreUsedIn(executor, [row])).get(row.id) ?? [];
}

/** The owner's view of a written row; a delegated write is scoped to its space. */
function writerView(target: { scope: SpaceScope; delegated?: boolean }): ConnectionView["owner"] {
  return { boundSpaceIds: target.delegated ? [target.scope.spaceId] : null };
}

/**
 * The single writer of the credential columns of `integration_connections`: every acquisition and
 * refresh converges here. An explicit `connectionId` updates, none inserts (no upsert by account).
 * `update-by-id` returns the written credential's revision, `null` when it wrote nothing.
 */
export async function persistCredentialBundle(
  target: Extract<PersistTarget, { kind: "update-by-id" }>,
  input: PersistCredentialInput,
): Promise<{ credentialRevision: string } | null>;
export async function persistCredentialBundle(
  target: PersistTarget,
  input: PersistCredentialInput,
): Promise<IntegrationConnectionSummary | null>;
export async function persistCredentialBundle(
  target: PersistTarget,
  input: PersistCredentialInput,
): Promise<IntegrationConnectionSummary | { credentialRevision: string } | null> {
  const hasInputs = input.inputs && Object.keys(input.inputs).length > 0;
  const ciphertext = encryptCredentialEnvelope({
    outputs: input.credentials,
    ...(hasInputs ? { inputs: input.inputs } : {}),
  });
  const now = new Date();

  if (target.kind === "insert") {
    await assertSpaceInScope(target.scope);
    const { userId, endUserId } = actorInsert(target.actor);
    if (!input.packageId || !input.authKey || input.accountId === undefined) {
      throw new Error("persistCredentialBundle(insert): packageId, authKey, accountId required");
    }
    // Narrowed locals: the guard's narrowing does not reach the transaction closure.
    const insertPackageId = input.packageId;
    const insertAuthKey = input.authKey;
    const insertAccountId = input.accountId;
    // An actor may hold N connections across any mix of auths. Label: identity or `labelHint`
    // (" (n)"-suffixed when taken), else "Connexion N" past the owner's highest N — unique per
    // owner in the scope under the advisory lock.
    const namedLabel = [input.identityLabel, input.labelHint]
      .map((raw) => (raw ? toMintedLabel(raw) : ""))
      .find((label) => label.length > 0);
    const row = await db.transaction(async (tx) => {
      // The client was chosen for this space: re-asked under its lock, so a concurrent narrowing
      // cannot leave a connection minted outside its reach.
      await lockMintingClientThenSpaces(tx, target.scope.orgId, input.clientRef, [
        target.scope.spaceId,
      ]);
      const spaceId = writesOrgScope(target) ? null : target.scope.spaceId;
      const key: ConnectionLabelKey = {
        orgId: target.scope.orgId,
        spaceId,
        integrationId: insertPackageId,
        ownerId: target.actor.id,
      };
      await lockLabelKeys(tx, [key]);
      const labelValue: string | SQL = namedLabel
        ? await firstFreeLabel(tx, key, namedLabel)
        : sql<string>`'Connexion ' || (COALESCE((SELECT MAX(substring(${integrationConnections.label} from '^Connexion ([0-9]+)$')::numeric) FROM ${integrationConnections} WHERE ${labelKeyFilter(key)} AND ${integrationConnections.label} ~ '^Connexion [0-9]+$'), 0) + 1)`;
      const inserted = await tx
        .insert(integrationConnections)
        .values({
          integrationId: insertPackageId,
          authKey: insertAuthKey,
          accountId: insertAccountId,
          orgId: target.scope.orgId,
          spaceId,
          originSpaceId: spaceId === null ? target.scope.spaceId : null,
          userId,
          endUserId,
          credentialsEncrypted: ciphertext,
          identityClaims: input.identityClaims ?? {},
          scopesGranted: input.scopesGranted ?? [],
          needsReconnection: false,
          clientRef: input.clientRef ?? null,
          variables: input.variables ?? null,
          oauthResource: input.oauthResource ?? null,
          expiresAt: input.expiresAt ?? null,
          refreshCheckedAt: now,
          label: labelValue,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return inserted[0];
    });
    if (!row) {
      throw new Error("persistCredentialBundle: insert returned no row");
    }
    if (userId) {
      await settleRecipients({
        orgId: target.scope.orgId,
        userId,
        packageId: insertPackageId,
        authKey: insertAuthKey,
      });
    }
    return serializeIntegrationConnection(row, {
      here: target.scope.spaceId,
      shares: [],
      owner: writerView(target),
    });
  }

  // UPDATE — shared column set; WHERE differs by target.
  const set: PgUpdateSetSource<typeof integrationConnections> = {
    credentialsEncrypted: ciphertext,
    expiresAt: input.expiresAt ?? null,
    needsReconnection: false,
    needsReconnectionCause: null,
    needsReconnectionAt: null,
    // A credential write proves the connection healthy: the escalation count restarts.
    refreshFailureCount: 0,
    // A fresh credential needs no sweep visit before the next day.
    refreshCheckedAt: now,
    updatedAt: now,
  };
  if (input.accountId !== undefined) set.accountId = input.accountId;
  if (input.identityClaims !== undefined) set.identityClaims = input.identityClaims;
  if (input.scopesGranted !== undefined) {
    set.scopesGranted = input.scopesGranted;
    // What the grant now holds is no longer a demand.
    set.requestedScopes = sql`array(select s from unnest(${integrationConnections.requestedScopes}) as s where s <> all(${sql`ARRAY[${sql.join(
      input.scopesGranted.map((g) => sql`${g}`),
      sql`, `,
    )}]::text[]`}))`;
  }
  // A reconnect re-stamps the minting client; the refresh write-back omits it.
  if (input.clientRef !== undefined) set.clientRef = input.clientRef;
  if (input.variables !== undefined) set.variables = input.variables;

  if (target.kind === "update-owned") {
    set.oauthResource = input.oauthResource ?? null;
    // The owner re-acquired the credential: the one write that records a reconnect.
    set.reconnectedAt = now;
    await assertSpaceInScope(target.scope);
    // The id must also match (packageId, authKey): otherwise a caller-supplied `connectionId`
    // could overwrite another integration's connection it owns. A mismatch matches no row (404).
    const ownerScope = and(
      eq(integrationConnections.id, target.connectionId),
      eq(integrationConnections.integrationId, target.packageId),
      eq(integrationConnections.authKey, target.authKey),
      ownRowInSpace(target.scope.spaceId, target.actor),
    );
    // Compare identities under the write lock. A placeholder names no known account.
    const checksVariables = input.variables !== undefined && input.variables !== null;
    const row = await db.transaction(async (tx) => {
      // A re-stamped client is locked before the row, the order a connect and a delete take.
      const restamped = input.clientRef !== undefined;
      if (restamped) await lockMintingClient(tx, target.scope.orgId, input.clientRef);
      const [existing] = await tx
        .select({
          id: integrationConnections.id,
          orgId: integrationConnections.orgId,
          accountId: integrationConnections.accountId,
          variables: integrationConnections.variables,
          spaceId: integrationConnections.spaceId,
          allTeamSpaces: integrationConnections.allTeamSpaces,
          userId: integrationConnections.userId,
          endUserId: integrationConnections.endUserId,
          clientRef: integrationConnections.clientRef,
        })
        .from(integrationConnections)
        .where(ownerScope)
        .limit(1)
        .for("update");
      if (!existing) return undefined;
      assertDelegatedReconnect(target.delegated, existing.spaceId, target.scope.spaceId);
      // Under the row lock, which an organization pin or default write key-shares: where the row
      // is used, and the organization level naming it, hold until commit.
      if (restamped)
        await assertReconnectClient(tx, existing, target.scope.spaceId, input.clientRef);
      if (!displayAccountId(input.accountId) || !displayAccountId(existing.accountId)) {
        throw conflict(
          "identity_mismatch",
          "The upstream account could not be verified. Use a different connection, or ask a space administrator to provide one. Existing shares, pins and schedules still use the original connection.",
        );
      }
      if (existing.accountId !== input.accountId) {
        throw conflict(
          "identity_mismatch",
          `This connection is linked to a different account (${existing.accountId}). Reconnect with the same account, or create a new connection.`,
        );
      }
      if (
        existing.variables &&
        checksVariables &&
        !sameConnectionVariables(connectionVariablesOf(existing.variables), input.variables!)
      ) {
        const instance = Object.entries(existing.variables)
          .map(([name, value]) => `${name}=${value}`)
          .join(", ");
        throw conflict(
          "identity_mismatch",
          `This connection is linked to a different instance (${instance}). Reconnect to the same instance, or create a new connection.`,
        );
      }
      const [updated] = await tx
        .update(integrationConnections)
        .set(set)
        .where(eq(integrationConnections.id, target.connectionId))
        .returning();
      if (!updated) return undefined;
      // A reconnect revives the connection: the death notice it answered is over.
      await settleReconnectionNotices(tx, target.scope.orgId, updated.id);
      if (input.scopesGranted !== undefined && updated.requestedScopes.length === 0)
        await settleScopeRequestNotices(tx, target.scope.orgId, updated.id);
      const shares = (await loadConnectionShares(tx, [updated.id])).get(updated.id) ?? [];
      return { updated, shares };
    });
    if (!row) {
      throw notFound(`Connection '${target.connectionId}' not found or not owned by caller`);
    }
    if (target.actor.type === "user") {
      await settleRecipients({
        orgId: target.scope.orgId,
        userId: target.actor.id,
        packageId: target.packageId,
        authKey: target.authKey,
      });
    }
    return serializeIntegrationConnection(row.updated, {
      here: target.scope.spaceId,
      shares: row.shares,
      owner: writerView(target),
    });
  }

  // update-by-id (system write-back), a no-op (`null`) on miss. The write clears the flag, so it
  // is gated on `needs_reconnection = false`: a `true` set concurrently by
  // `markIntegrationConnectionNeedsReconnection` survives (that row's credentials are stale anyway).
  const { clientRef, credentialsEncrypted } = target.expect;
  const byIdWhere = and(
    eq(integrationConnections.id, target.connectionId),
    clientRef === null
      ? isNull(integrationConnections.clientRef)
      : eq(integrationConnections.clientRef, clientRef),
    eq(integrationConnections.credentialsEncrypted, credentialsEncrypted),
    eq(integrationConnections.needsReconnection, false),
  );
  const [row] = await db.update(integrationConnections).set(set).where(byIdWhere).returning({
    credentialRevision,
    orgId: integrationConnections.orgId,
    requestedScopes: integrationConnections.requestedScopes,
  });
  if (!row) return null;
  if (input.scopesGranted !== undefined && row.requestedScopes.length === 0)
    await settleScopeRequestNotices(db, row.orgId, target.connectionId);
  return { credentialRevision: row.credentialRevision };
}

/**
 * One connection's decrypted credential fields (`null`: gone or unreadable). Keyed by id alone: the
 * caller must have established that the actor owns it. `mintedBy` also requires the connection to
 * have been minted through that OAuth client.
 */
export async function getIntegrationConnectionCredentialFields(
  connectionId: string,
  filter: { mintedBy?: string } = {},
): Promise<Record<string, string> | null> {
  const [row] = await db
    .select({ credentialsEncrypted: integrationConnections.credentialsEncrypted })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.id, connectionId),
        filter.mintedBy === undefined
          ? undefined
          : eq(integrationConnections.clientRef, filter.mintedBy),
      ),
    )
    .limit(1);
  if (!row?.credentialsEncrypted) return null;
  const fields = decryptForDisplay(() => decryptCredentialsToStringMap(row.credentialsEncrypted), {
    connectionId,
  });
  return fields === KEY_UNAVAILABLE ? null : fields;
}

/** The columns an announcement to a connection's owner reads, off the row it is about. */
const ownerColumns = {
  orgId: integrationConnections.orgId,
  spaceId: integrationConnections.spaceId,
  integrationId: integrationConnections.integrationId,
  authKey: integrationConnections.authKey,
  userId: integrationConnections.userId,
  endUserId: integrationConnections.endUserId,
};

/** Announce the death of the connection `connectionId` to its owner (the CHECK: user XOR end user). */
function announceConnectionDeath(
  connectionId: string,
  row: Pick<typeof integrationConnections.$inferSelect, keyof typeof ownerColumns>,
  cause: CredentialDeathCause,
): void {
  void trackAudit(
    recordAudit({
      orgId: row.orgId,
      spaceId: row.spaceId,
      actorType: "system",
      action: "integration.connection.needs_reconnection",
      resourceType: "integration_connection",
      resourceId: connectionId,
      after: { cause },
    }),
  );
  announceCredentialNeedsReconnection({
    kind: "integration_connection",
    orgId: row.orgId,
    spaceId: row.spaceId,
    connectionId,
    packageId: row.integrationId,
    authKey: row.authKey,
    owner: actorFromIds(row.userId, row.endUserId)!,
    cause,
  });
}

/** One of two flip points; announces only its own flip. */
export async function markIntegrationConnectionNeedsReconnection(
  connectionId: string,
  cause: CredentialDeathCause,
): Promise<void> {
  const [flipped] = await db
    .update(integrationConnections)
    .set({
      needsReconnection: true,
      needsReconnectionCause: cause,
      needsReconnectionAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(integrationConnections.id, connectionId),
        eq(integrationConnections.needsReconnection, false),
      ),
    )
    .returning(ownerColumns);
  if (flipped) announceConnectionDeath(connectionId, flipped, cause);
}

/** How {@link recordIntegrationRefreshFailure} counts a failure toward `maxFailures`. */
type RefreshFailureGate =
  /** A transient OAuth refresh failure: escalates only once the token expired `graceSeconds` ago. */
  | { graceSeconds: number }
  /** An upstream 401 on an unrefreshable credential, counted only while `reachable` holds. */
  | { reachable: SQL };

/**
 * Record a credential failure (a transient refresh failure, or an upstream rejection of an
 * unrefreshable credential): increment and escalation in one statement, so concurrent failures lose
 * no count; `needsReconnection` is OR'd, never cleared. The statement joins the row's previous
 * flag (locked `FOR UPDATE` in a CTE, `UPDATE ... FROM`), so it knows whether THIS statement
 * flipped it and announces exactly then. `null` when no row was counted.
 */
export async function recordIntegrationRefreshFailure(
  connectionId: string,
  maxFailures: number,
  gate: RefreshFailureGate,
): Promise<{ failures: number; needsReconnection: boolean } | null> {
  const failures = sql`${integrationConnections.refreshFailureCount} + 1`;
  const cause: CredentialDeathCause =
    "reachable" in gate ? "unrefreshable" : "refresh_failures_exhausted";
  const escalates =
    "reachable" in gate
      ? sql`${failures} >= ${maxFailures}`
      : sql`${failures} >= ${maxFailures} AND ${integrationConnections.expiresAt} IS NOT NULL AND ${integrationConnections.expiresAt} < now() - make_interval(secs => ${gate.graceSeconds})`;
  const prev = db.$with("prev").as(
    db
      .select({
        id: integrationConnections.id,
        wasFlagged: integrationConnections.needsReconnection,
      })
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.id, connectionId),
          "reachable" in gate ? gate.reachable : undefined,
        ),
      )
      .for("update"),
  );
  const [row] = await db
    .with(prev)
    .update(integrationConnections)
    .set({
      refreshFailureCount: failures,
      needsReconnection: sql`${integrationConnections.needsReconnection} OR (${escalates})`,
      needsReconnectionCause: sql`CASE WHEN NOT ${integrationConnections.needsReconnection} AND (${escalates}) THEN ${cause} ELSE ${integrationConnections.needsReconnectionCause} END`,
      needsReconnectionAt: sql`CASE WHEN NOT ${integrationConnections.needsReconnection} AND (${escalates}) THEN now() ELSE ${integrationConnections.needsReconnectionAt} END`,
      updatedAt: sql`now()`,
    })
    .from(prev)
    .where(eq(integrationConnections.id, prev.id))
    .returning({
      failures: integrationConnections.refreshFailureCount,
      needsReconnection: integrationConnections.needsReconnection,
      wasFlagged: prev.wasFlagged,
      ...ownerColumns,
    });
  if (!row) return null;
  if (row.needsReconnection && !row.wasFlagged) {
    announceConnectionDeath(connectionId, row, cause);
  }
  return { failures: row.failures, needsReconnection: row.needsReconnection };
}

/**
 * Count an upstream rejection of an unrefreshable credential toward `maxFailures`, while `reach`
 * reaches the connection and it still holds `revision`. `null` when nothing was counted.
 */
export async function recordUnrefreshableRejection(
  connectionId: string,
  integrationId: string,
  reach: { spaceId: string; actor: Actor },
  revision: string,
  maxFailures: number,
): Promise<{ failures: number; maxFailures: number; needsReconnection: boolean } | null> {
  const counted = await recordIntegrationRefreshFailure(connectionId, maxFailures, {
    reachable: and(
      reachableConnection(connectionId, integrationId, reach),
      eq(credentialRevision, revision),
    )!,
  });
  return counted && { ...counted, maxFailures };
}

/**
 * A successful call ends the rejection streak, for a non-OAuth2 connection only (an OAuth2 count
 * tracks refreshes, which a call does not prove). A flagged connection keeps its count.
 */
async function clearRejections(connection: SQL): Promise<void> {
  await db
    .update(integrationConnections)
    .set({ refreshFailureCount: 0 })
    .where(
      and(
        connection,
        gt(integrationConnections.refreshFailureCount, 0),
        isNull(integrationConnections.clientRef),
        eq(integrationConnections.needsReconnection, false),
      ),
    );
}

/** {@link clearRejections} after a 2xx the platform relayed for a caller with `reach`. */
export function clearUpstreamRejections(
  connectionId: string,
  integrationId: string,
  reach: { spaceId: string; actor: Actor },
): Promise<void> {
  return clearRejections(reachableConnection(connectionId, integrationId, reach));
}

/** {@link clearRejections} on a run's report of a 2xx with credential `revision`, while in reach. */
export function clearReachableUpstreamRejections(
  connectionId: string,
  integrationId: string,
  context: { spaceId: string; actor: Actor },
  revision: string,
): Promise<void> {
  return clearRejections(
    and(
      reachableConnection(connectionId, integrationId, context),
      eq(credentialRevision, revision),
    )!,
  );
}

/**
 * Record the scopes a server asked for (`insufficient_scope`) that a connection does not hold, for
 * a caller whose `reach` reaches it. The ONE writer of `requested_scopes`, whatever the door (the
 * credential proxy outside a run, a run's report); {@link persistCredentialBundle} is the one
 * that clears it. Only valid scope tokens are kept, at most `MAX_REQUIRED_SCOPES`. Only an
 * OAuth2 connection (one with a minting client) takes a demand: a consent is what grants scopes,
 * and only its grant ever clears them. A demand that gains a scope is announced to the owner; a
 * call made by a `run` also stamps the standing demand on that run (`scope_requests`).
 */
export async function recordRequestedScopes(
  connectionId: string,
  integrationId: string,
  reach: { spaceId: string; actor: Actor },
  scopes: readonly string[],
  run?: { orgId: string; id: string },
): Promise<string[] | null> {
  const asked = await scopesTheConnectCanRequest(connectionId, integrationId, reach, scopes);
  if (asked.length === 0) return null;
  // Read and written under the row's lock: two concurrent demands merge, never overwrite each other.
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        granted: integrationConnections.scopesGranted,
        requested: integrationConnections.requestedScopes,
        ...ownerColumns,
      })
      .from(integrationConnections)
      .where(
        and(
          reachableConnection(connectionId, integrationId, reach),
          isNotNull(integrationConnections.clientRef),
        ),
      )
      .limit(1)
      .for("update");
    if (!row) return null;
    const granted = new Set(row.granted);
    // At the cap the oldest demands give way: the latest refusal is the one the owner can act on.
    const next = [...new Set([...row.requested, ...asked].filter((s) => !granted.has(s)))].slice(
      -MAX_REQUIRED_SCOPES,
    );
    if (next.length === row.requested.length && next.every((s, i) => s === row.requested[i]))
      return { next, announce: null };
    await tx
      .update(integrationConnections)
      .set({ requestedScopes: next })
      .where(reachableConnection(connectionId, integrationId, reach));
    return { next, announce: next.some((s) => !row.requested.includes(s)) ? row : null };
  });
  if (!outcome) return null;
  const { next, announce } = outcome;
  if (announce) {
    announceRequestedScopes({
      orgId: announce.orgId,
      spaceId: announce.spaceId,
      connectionId,
      owner: actorFromIds(announce.userId, announce.endUserId)!,
    });
    void trackAudit(
      recordAudit({
        orgId: announce.orgId,
        spaceId: announce.spaceId,
        actorType: reach.actor.type,
        actorId: reach.actor.id,
        action: "integration.connection.scopes_requested",
        resourceType: "integration_connection",
        resourceId: connectionId,
        after: {
          packageId: integrationId,
          authKey: announce.authKey,
          scopesAdded: next.filter((s) => !announce.requested.includes(s)),
          requestedScopes: next,
          ...(run ? { runId: run.id } : {}),
        },
      }),
    );
  }
  if (run && next.length > 0) {
    await recordRunScopeRequest(run.orgId, run.id, { integrationId, connectionId, scopes: next });
  }
  return next;
}

/**
 * The valid scope tokens of `scopes` that a reconnect of this connection may request: the connect
 * kickoffs refuse a scope outside the auth's `scope_catalog` (`scope_not_in_catalog`), so a demand
 * the catalog does not carry could never be granted, hence never cleared. No catalog: all of them.
 */
async function scopesTheConnectCanRequest(
  connectionId: string,
  integrationId: string,
  reach: { spaceId: string; actor: Actor },
  scopes: readonly string[],
): Promise<string[]> {
  const valid = sanitiseRequiredScopes(scopes);
  if (valid.length === 0) return [];
  const [row] = await db
    .select({ orgId: integrationConnections.orgId, authKey: integrationConnections.authKey })
    .from(integrationConnections)
    .where(reachableConnection(connectionId, integrationId, reach))
    .limit(1);
  if (!row) return [];
  const read = await readIntegrationManifestForConnect(
    { orgId: row.orgId, spaceId: reach.spaceId },
    integrationId,
  );
  if (!read.ok) return [];
  return partitionScopesByAuthCatalog(read.manifest.auths?.[row.authKey], valid).declared;
}

/** The rejection streak a connection carries into a call: its count, for a non-OAuth2 auth only. */
export function upstreamRejectionStreak(connection: {
  clientRef: string | null;
  refreshFailureCount: number;
}): number {
  return connection.clientRef === null ? connection.refreshFailureCount : 0;
}

/** Persist from an acquisition path: unlike the refresh write-back, it always sets identity and grant. */
export async function saveIntegrationConnection(
  scope: SpaceScope,
  input: StoreConnectionInput,
): Promise<IntegrationConnectionSummary> {
  const persistInput: PersistCredentialInput = {
    credentials: input.credentials,
    accountId: input.accountId,
    identityClaims: input.identityClaims ?? {},
    scopesGranted: input.scopesGranted ?? [],
    expiresAt: input.expiresAt ?? null,
    identityLabel: input.identityLabel,
    ...(input.labelHint ? { labelHint: input.labelHint } : {}),
    ...(input.clientRef !== undefined ? { clientRef: input.clientRef } : {}),
    variables: input.variables ?? null,
    ...(input.oauthResource !== undefined ? { oauthResource: input.oauthResource } : {}),
  };
  const summary = input.connectionId
    ? await persistCredentialBundle(
        {
          kind: "update-owned",
          scope,
          actor: input.actor,
          connectionId: input.connectionId,
          packageId: input.packageId,
          authKey: input.authKey,
          ...(input.delegated ? { delegated: true } : {}),
        },
        persistInput,
      )
    : await persistCredentialBundle(
        {
          kind: "insert",
          scope,
          actor: input.actor,
          ...(input.delegated ? { delegated: true } : {}),
        },
        { ...persistInput, packageId: input.packageId, authKey: input.authKey },
      );
  return summary!;
}

/**
 * The actions `caller` holds on each of `rows`, listed from `scope`'s space: {@link connectionActions},
 * with `reconnect` only where a reconnect from this space can open ({@link reconnectableIn}), and
 * no `unshare_here` in a team space the row's `all_team_spaces` covers (its withdrawal is a 409).
 */
export async function listedConnectionActions(
  scope: SpaceScope,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
  rows: readonly SelectableRow[],
) {
  const actor = caller.principal.actor;
  const renewable = await reconnectableIn(
    scope.orgId,
    actor,
    rows
      .filter((row) => actorOwns(actor, row))
      .map((row) => ({ ...row, connectionId: row.id, packageId: row.integrationId })),
    [scope.spaceId],
    () => caller.governs,
  );
  const [here] = await db
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.id, scope.spaceId));
  const teamSpace = here?.ownerUserId === null;
  return (row: SelectableRow, rowShares: readonly string[]) =>
    connectionActions(
      row,
      caller,
      rowShares.includes(scope.spaceId) && !(row.allTeamSpaces && teamSpace),
      orgRole,
    ).filter((action) => action !== "reconnect" || renewable.has(row.id));
}

/**
 * The resolver's `usable` set, each row projected for `caller` with the actions it holds and, for
 * its owner, the spaces it may share it into (`orgRole` `null`: none). `locked_by`: what a 409 would
 * refuse — an own row's delete, another's withdrawal from this space. `lastUsedAt` on each row a
 * call-journal reader may see.
 */
export async function listIntegrationConnections(
  scope: SpaceScope,
  packageId: string,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
): Promise<IntegrationConnectionSummary[]> {
  await assertSpaceInScope(scope);
  const actor = caller.principal.actor;
  const rows = await listReachableConnections(
    { spaceId: scope.spaceId, actor, principal: caller.principal },
    "usable",
    [packageId],
  );
  if (rows.length === 0) return [];
  const actionsOf = await listedConnectionActions(scope, caller, orgRole, rows);
  const ownerName = await resolveConnectionOwnerNames(rows);
  const ownRows = rows.filter((row) => actorOwns(actor, row));
  const own = ownRows.map((row) => row.id);
  const others = rows.filter((row) => !actorOwns(actor, row)).map((row) => row.id);
  const locks = new Map([
    ...(await connectionLocks(db, own)),
    ...(await connectionLocks(db, others, scope.spaceId)),
  ]);
  const shares = await loadConnectionShares(
    db,
    rows.map((row) => row.id),
  );
  const shareable = await shareableSpaces(
    caller,
    rows,
    new Map(orgRole ? [[scope.orgId, orgRole]] : []),
  );
  // A row's last use, as the call journal reads it to the caller: its owner, every call within the
  // credential's binding; the space's governor, another's calls made in this space; anyone else,
  // no `lastUsedAt` key.
  const readsLastUse = (row: (typeof rows)[number]) => caller.governs || actorOwns(actor, row);
  const [ownLastUse, spaceLastUse] = await Promise.all([
    lastConnectionCallAt(own, { owner: caller.principal.binding }),
    lastConnectionCallAt(caller.governs ? others : [], { space: scope }),
  ]);
  const lastUseOf = (row: (typeof rows)[number]) =>
    (actorOwns(actor, row) ? ownLastUse : spaceLastUse).get(row.id)?.toISOString() ?? null;
  return rows.map((row) => {
    const rowShares = shares.get(row.id) ?? [];
    const view = connectionViewOf(caller.principal, row, scope.spaceId, rowShares);
    return {
      ...serializeIntegrationConnection(row, view),
      owner_name: ownerName(row),
      locked_by: locks.get(row.id)?.layer ?? null,
      locked_by_level: locks.get(row.id)?.level ?? null,
      allowed_actions: actionsOf(row, rowShares),
      ...(view.owner && row.userId !== null
        ? { shareable_spaces: shareable.get(row.id) ?? [] }
        : {}),
      ...(readsLastUse(row) ? { lastUsedAt: lastUseOf(row) } : {}),
    };
  });
}

/** One integration the actor could attach to an agent (own and/or shared into the space). */
interface UsableIntegration {
  integration_package_id: string;
  name: string;
  source: "own" | "shared" | "both";
  /** How its tools are reached: `source.kind` of the governing manifest (AFPS default `none`). */
  source_kind: IntegrationSourceKind;
  /**
   * Whether the integration is active in the space. False: the actor holds a connection usable here
   * but a run could bind nothing of it until the integration is switched on (or offered) here.
   */
  active: boolean;
  /** The integration's own manifest version, so a caller pins a satisfiable range. */
  version?: string;
  /** AFPS §4.4 `default_tools`: what an agent inherits without a `tools` selection. */
  default_tools?: readonly string[] | "*";
  /** Why it is placed in the space (`placementVia`); `null` when it is not placed there. */
  via: PlacementVia | null;
  /** Present (true) when none of the actor's usable connections of it is healthy. */
  needs_reconnection?: true;
  /** The connections the actor may bind there, oldest first: a label resolves to an id here. */
  connections: UsableConnection[];
}

/** One connection the actor may bind in the space (what `connection_overrides` names). */
interface UsableConnection {
  id: string;
  label: string;
  account_id: string;
  /** False: a colleague's connection shared into the space, never bound without being named. */
  owned_by_actor: boolean;
  needs_reconnection: boolean;
}

/**
 * The integrations the actor holds a connection it may bind ({@link usableInSpace}) for, one per
 * integration; `source`: own, shared, or both. `active` says whether the integration is switched on
 * in the space, as a run or a proxy call requires: an inactive one binds nothing here, and is listed
 * so the actor can be told its connection exists and why a run does not use it. A connection whose
 * auth the integration no longer declares binds nowhere and is left out, with an integration left
 * with none. Declared auths are the published manifest's; the draft's only while the integration
 * has no published version at all (the sheet's fallback); an integration whose versions exist but
 * none resolves declares none, as the sheet answers 404 there.
 */
export async function listUsableIntegrationsForActor(
  scope: SpaceScope,
  principal: ConnectionPrincipal,
): Promise<UsableIntegration[]> {
  await assertSpaceInScope(scope);
  const actor = principal.actor;
  const rows = await db
    .select({
      id: integrationConnections.id,
      integrationId: integrationConnections.integrationId,
      label: integrationConnections.label,
      authKey: integrationConnections.authKey,
      accountId: integrationConnections.accountId,
      userId: integrationConnections.userId,
      endUserId: integrationConnections.endUserId,
      shared: sql<boolean>`${sharedInto(scope.spaceId)}`,
      needsReconnection: integrationConnections.needsReconnection,
    })
    .from(integrationConnections)
    .where(and(usableInSpace(scope.spaceId, actor), meConnectionAuthorityFilter(principal)))
    .orderBy(...OLDEST_FIRST);
  if (rows.length === 0) return [];

  const listedIds = [...new Set(rows.map((row) => row.integrationId))];
  const [pkgRows, published] = await Promise.all([
    db
      .select({ id: packages.id, draftManifest: packages.draftManifest })
      .from(packages)
      .where(inArray(packages.id, listedIds)),
    readPublishedIntegrationManifests(listedIds, scope.orgId),
  ]);
  const drafts = new Map(pkgRows.map((p) => [p.id, p.draftManifest] as const));
  const declaresAuth = (row: { integrationId: string; authKey: string }) =>
    Object.hasOwn(
      governingIntegrationManifest(row.integrationId, published, drafts.get(row.integrationId))
        ?.auths ?? {},
      row.authKey,
    );

  const acc = new Map<
    string,
    { own: boolean; shared: boolean; healthy: boolean; connections: UsableConnection[] }
  >();
  for (const row of rows.filter(declaresAuth)) {
    const entry = acc.get(row.integrationId) ?? {
      own: false,
      shared: false,
      healthy: false,
      connections: [],
    };
    const owned = actorOwns(actor, row);
    entry.own ||= owned;
    entry.shared ||= row.shared;
    entry.healthy ||= !row.needsReconnection;
    entry.connections.push({
      id: row.id,
      label: row.label,
      account_id: row.accountId,
      owned_by_actor: owned,
      needs_reconnection: row.needsReconnection,
    });
    acc.set(row.integrationId, entry);
  }

  // Sorted on purpose: an unordered SELECT may permute it between identical calls.
  const ids = [...acc.keys()].sort();
  if (ids.length === 0) return [];
  const activations = await resolveIntegrationActivations(ids, scope.spaceId);
  const nameMap = new Map(pkgRows.map((p) => [p.id, getPackageDisplayName(p)]));
  // The integration's own version, off the selected draft manifest: a caller pinning a
  // `dependencies.integrations` range needs no guess.
  const versionMap = new Map(
    pkgRows.map((p) => {
      const m = p.draftManifest as { version?: unknown } | null;
      return [p.id, typeof m?.version === "string" ? m.version : undefined] as const;
    }),
  );
  // AFPS §4.4 `default_tools`, off the same manifest: what an agent-builder inherits.
  const defaultToolsMap = new Map(
    pkgRows.map((p) => [p.id, readDefaultTools(p.draftManifest as IntegrationManifest)] as const),
  );

  return ids.map((integrationId) => {
    const { own, shared, healthy, connections } = acc.get(integrationId)!;
    const source: UsableIntegration["source"] = own && shared ? "both" : own ? "own" : "shared";
    const { active: isActive, via } = activations.get(integrationId)!;
    const governing = governingIntegrationManifest(
      integrationId,
      published,
      drafts.get(integrationId),
    );
    return {
      integration_package_id: integrationId,
      name: nameMap.get(integrationId) ?? integrationId,
      source,
      source_kind: sourceKindOrNone(governing),
      active: isActive,
      via,
      // What a run would bind: nothing of an inactive integration.
      ...(isActive
        ? {
            version: versionMap.get(integrationId),
            default_tools: defaultToolsMap.get(integrationId),
          }
        : {}),
      ...(healthy ? {} : { needs_reconnection: true as const }),
      connections,
    };
  });
}

type ConnectionLockLayer = NonNullable<IntegrationConnectionSummary["locked_by"]>;

/**
 * A pin or default naming a connection: its layer, its level, the space storing it (space level),
 * and a pin's agent.
 */
export interface ConnectionLock {
  layer: ConnectionLockLayer;
  level: GovernanceLevel;
  spaceId?: string;
  agentPackageId?: string;
}

/** Which lock {@link connectionLocks} keeps for an id: a pin over a default, a space's over the organization's. */
function lockRank(lock: ConnectionLock): number {
  return (lock.layer === "admin_pin" ? 0 : 2) + (lock.level === "space" ? 0 : 1);
}

/**
 * Which of `ids` an admin pin or a default names, in `inSpaceId` when given (the admin pin and
 * default in force there, the organization's included), else anywhere: each binds whole, so
 * neither may lose a member. A member pin never locks — its owner's next run reports the loss.
 * Several naming one id: the pin wins over the default, a space's own over the organization's.
 */
export async function connectionLocks(
  executor: DbOrTx,
  ids: readonly string[],
  inSpaceId?: string,
): Promise<Map<string, ConnectionLock>> {
  const locks = new Map<string, ConnectionLock>();
  if (ids.length === 0) return locks;
  const idList = [...ids];
  const here = (inSpace: (spaceId: string) => SQL) =>
    inSpaceId === undefined ? undefined : inSpace(inSpaceId);
  const [pins, orgPins, defaults, orgDefaults] = await Promise.all([
    executor
      .select({
        connectionIds: integrationPins.connectionIds,
        spaceId: integrationPins.spaceId,
        agentPackageId: integrationPins.packageId,
      })
      .from(integrationPins)
      .where(
        and(
          isNull(integrationPins.userId),
          here((id) => eq(integrationPins.spaceId, id)),
          arrayOverlaps(integrationPins.connectionIds, idList),
        ),
      ),
    executor
      .select({
        connectionIds: orgIntegrationPins.connectionIds,
        agentPackageId: orgIntegrationPins.packageId,
      })
      .from(orgIntegrationPins)
      .where(and(here(orgPinInForceIn), arrayOverlaps(orgIntegrationPins.connectionIds, idList))),
    executor
      .select({
        connectionIds: spaceIntegrationDefaults.connectionIds,
        spaceId: spaceIntegrationDefaults.spaceId,
      })
      .from(spaceIntegrationDefaults)
      .where(
        and(
          here((id) => eq(spaceIntegrationDefaults.spaceId, id)),
          arrayOverlaps(spaceIntegrationDefaults.connectionIds, idList),
        ),
      ),
    executor
      .select({ connectionIds: orgIntegrationDefaults.connectionIds })
      .from(orgIntegrationDefaults)
      .where(
        and(here(orgDefaultInForceIn), arrayOverlaps(orgIntegrationDefaults.connectionIds, idList)),
      ),
  ]);
  const wanted = new Set(ids);
  type Named = [connectionIds: string[], lock: ConnectionLock];
  const named: Named[] = [
    ...pins.map(({ connectionIds, spaceId, agentPackageId }): Named => [
      connectionIds,
      { layer: "admin_pin", level: "space", spaceId, agentPackageId },
    ]),
    ...orgPins.map(({ connectionIds, agentPackageId }): Named => [
      connectionIds,
      { layer: "admin_pin", level: "organization", agentPackageId },
    ]),
    ...defaults.map(({ connectionIds, spaceId }): Named => [
      connectionIds,
      { layer: "org_default", level: "space", spaceId },
    ]),
    ...orgDefaults.map(({ connectionIds }): Named => [
      connectionIds,
      { layer: "org_default", level: "organization" },
    ]),
  ];
  for (const [connectionIds, lock] of named) {
    for (const id of connectionIds) {
      if (!wanted.has(id)) continue;
      const held = locks.get(id);
      if (!held || lockRank(lock) < lockRank(held)) locks.set(id, lock);
    }
  }
  return locks;
}

/** 409 `connection_pinned` while {@link connectionLocks} locks one of `ids` in any space. */
export async function assertConnectionsUnpinned(
  tx: Tx,
  ids: readonly string[],
  refused: string,
): Promise<void> {
  const locks = [...(await connectionLocks(tx, ids)).values()];
  const first = locks.sort((a, b) => lockRank(a) - lockRank(b))[0];
  if (first) throw connectionPinned(refused, first);
}

/**
 * 409 `connection_pinned`: `refused`, and where to remove the connection from first, also as the
 * extension members `layer`, `level`, `space_id` (the space storing it, or for the
 * organization's, the space it binds in when one is judged) and `agent_package_id` (a pin's).
 */
function connectionPinned(refused: string, lock: ConnectionLock): ApiError {
  const where =
    lock.layer === "admin_pin"
      ? lock.level === "organization"
        ? `an organization admin pin names it${lock.agentPackageId ? ` for agent '${lock.agentPackageId}'` : ""}. Remove it from that pin first, at the organization level.`
        : `an admin pin of space '${lock.spaceId}' names it${lock.agentPackageId ? ` for agent '${lock.agentPackageId}'` : ""}. Remove it from that pin first.`
      : lock.level === "organization"
        ? "an organization default names it. Remove it from that default first, at the organization level."
        : `the default of space '${lock.spaceId}' names it. Remove it from that default first.`;
  return conflict("connection_pinned", `${refused} while ${where}`, {
    layer: lock.layer,
    level: lock.level,
    ...(lock.spaceId ? { space_id: lock.spaceId } : {}),
    ...(lock.agentPackageId ? { agent_package_id: lock.agentPackageId } : {}),
  });
}

/** Delete one own row `principal` reaches ({@link forgetDeletedConnection}); `null` when none. */
export async function deleteOwnConnection(
  principal: ConnectionPrincipal,
  connectionId: string,
): Promise<{ orgId: string; disabledScheduleIds: string[] } | null> {
  const { actor } = principal;
  return db.transaction(async (tx) => {
    const schedulesByPin = await schedulesByPinNaming(
      tx,
      [connectionId],
      actor.type === "user" ? [actor.id] : [],
    );
    const [row] = await tx
      .select({
        ...deletedConnectionOwner,
        orgId: integrationConnections.orgId,
        spaceId: integrationConnections.spaceId,
      })
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.id, connectionId),
          actorFilter(principal.actor, integrationConnections),
          meConnectionAuthorityFilter(principal),
        ),
      )
      .for("update");
    if (!row) return null;
    if (boundSpacesOf(principal) !== null && row.spaceId === null) {
      throw forbidden(
        "A credential bound to spaces cannot delete a connection serving the whole organization",
      );
    }
    await assertConnectionsUnpinned(tx, [connectionId], "Connection cannot be deleted");
    await tx.delete(integrationConnections).where(eq(integrationConnections.id, row.id));
    return {
      orgId: row.orgId,
      disabledScheduleIds: await forgetDeletedConnection(tx, row, schedulesByPin),
    };
  });
}

export const deletedConnectionOwner = {
  id: integrationConnections.id,
  userId: integrationConnections.userId,
  endUserId: integrationConnections.endUserId,
};

/** A member pin a connection delete may drop, and its schedules to lock in id order. */
interface PinNaming {
  spaceId: string;
  integrationId: string;
  /** Every schedule in its scope, before resolving which ones use its integration. */
  scheduleIds: string[];
}

/** The member pins naming the connections, governance-locked, with the schedules to lock together. */
export async function schedulesByPinNaming(
  tx: Tx,
  connectionIds: string[],
  ownerIds: string[],
): Promise<Map<string, PinNaming>> {
  const pins = await lockGovernanceOfPinsNaming(tx, connectionIds, ownerIds);
  const schedulesByPin = new Map<string, PinNaming>(
    pins.map(({ id, spaceId, integrationId }) => [id, { spaceId, integrationId, scheduleIds: [] }]),
  );
  if (pins.length === 0) return schedulesByPin;
  const scopes = pins.map((pin) => ({
    space_id: pin.spaceId,
    package_id: pin.agentPackageId,
    user_id: pin.userId,
  }));
  const rows = await tx
    .select({
      id: schedules.id,
      spaceId: schedules.spaceId,
      packageId: schedules.packageId,
      userId: schedules.userId,
    })
    .from(schedules)
    .where(inPinScopes(scopes));
  for (const pin of pins) {
    schedulesByPin.get(pin.id)!.scheduleIds = rows
      .filter(
        (row) =>
          row.spaceId === pin.spaceId &&
          row.packageId === pin.agentPackageId &&
          row.userId === pin.userId,
      )
      .map((row) => row.id);
  }
  return schedulesByPin;
}

/** The schedules of a member pin of `scopes` (its space, agent and member): one bind parameter. */
function inPinScopes(
  scopes: readonly { space_id: string; package_id: string; user_id: string | null }[],
): SQL {
  return sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(scopes)}::jsonb)
    AS lp(space_id text, package_id text, user_id text)
    WHERE lp.space_id = ${schedules.spaceId} AND lp.package_id = ${schedules.packageId}
    AND lp.user_id = ${schedules.userId})`;
}

/** The schedules `schedulesByPin` holds, as a lock filter; `undefined` for none. */
export function schedulesIn(schedulesByPin: ReadonlyMap<string, PinNaming>): SQL | undefined {
  const ids = [...schedulesByPin.values()].flatMap((pin) => pin.scheduleIds);
  return ids.length > 0 ? inArray(schedules.id, ids) : undefined;
}

/**
 * Drop a deleted connection from its owner's member pins and schedule overrides, and disable the
 * schedules {@link planConnectionForget} and an emptied pin leave unnamed. Returns those schedules:
 * the caller removes their jobs once committed (importing the scheduler would close a cycle).
 */
export async function forgetDeletedConnection(
  tx: Tx,
  row: { id: string; userId: string | null; endUserId: string | null },
  schedulesByPin: ReadonlyMap<string, PinNaming>,
): Promise<string[]> {
  // `integration_connections` holds exactly one owner id.
  const owner = actorFromIds(row.userId, row.endUserId)!;
  const plan = await planConnectionForget(
    tx,
    { id: row.id, owner },
    { lock: true, alsoLock: schedulesIn(schedulesByPin) },
  );
  // A pin emptied by the delete goes (only an explicit write pins to none). One created since the
  // read holds no lock yet: taken after the row locks, a deadlock with a schedule write holding it
  // is detected by Postgres and fails the delete, never a race.
  await lockIntegrationGovernances(
    tx,
    plan.pins.filter((pin) => pin.nextConnectionIds.length === 0 && !schedulesByPin.has(pin.id)),
  );
  const emptied = await rewriteConnectionSets(
    tx,
    integrationPins,
    plan.pins,
    new Map(plan.pins.map((pin) => [pin.id, pin.nextConnectionIds])),
  );
  const layers = emptied.map((pin) => pinLayer(pin, owner.id));
  const mayName = await schedulesLayersMayName(layers, tx);
  const unnamed = await disableSchedulesLeftUnnamedByLayers(
    tx,
    layers.map((layer, index) => ({ layer, scheduleIds: mayName[index]! })),
    "connection_deleted",
  );
  for (const schedule of plan.schedules) {
    await tx
      .update(schedules)
      .set({
        connectionOverrides: schedule.nextOverrides,
        ...(schedule.disables
          ? { enabled: false, disabledReason: "connection_deleted" as const, nextRunAt: null }
          : {}),
        updatedAt: nextScheduleVersion,
      })
      .where(eq(schedules.id, schedule.id));
  }
  await disableSchedules(tx, plan.foreignScheduleIds, "connection_deleted");
  return [
    ...plan.schedules.flatMap((s) => (s.disables ? [s.id] : [])),
    ...plan.foreignScheduleIds,
    ...unnamed,
  ];
}

/** A connection that stops serving one space, and its owner. */
interface ConnectionLeavingSpace {
  id: string;
  owner: Actor;
  inSpaceId: string;
}

/**
 * `leaving` as the row source `lv(id, space_id, user_id)`: one bind parameter whatever its size,
 * where a list of pairs would spend several per pair.
 */
function leavingRows(leaving: readonly ConnectionLeavingSpace[]): SQL {
  const rows = leaving.map((item) => ({
    id: item.id,
    space_id: item.inSpaceId,
    user_id: item.owner.type === "user" ? item.owner.id : null,
  }));
  return sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS lv(id uuid, space_id text, user_id text)`;
}

/** A row of `table` (an admin pin or an org default) naming a connection of `leaving` in its space. */
function namesLeavingConnection(
  leaving: readonly ConnectionLeavingSpace[],
  table: typeof integrationPins | typeof spaceIntegrationDefaults,
): SQL {
  return sql`EXISTS (SELECT 1 FROM ${leavingRows(leaving)}
    WHERE lv.space_id = ${table.spaceId} AND ${table.connectionIds} @> ARRAY[lv.id])`;
}

/**
 * 409 `connection_pinned` while an admin pin or a default of a space of `leaving` names the
 * connection leaving it, or an organization pin or default naming it covers that space (a team
 * space): one check per layer over the whole set. `refused` words the refusal for that space.
 */
export async function assertUnpinnedWhereLeaving(
  tx: Tx,
  leaving: readonly ConnectionLeavingSpace[],
  refused: (spaceId: string) => string,
): Promise<void> {
  if (leaving.length === 0) return;
  const [pin] = await tx
    .select({ spaceId: integrationPins.spaceId, agentPackageId: integrationPins.packageId })
    .from(integrationPins)
    .where(and(isNull(integrationPins.userId), namesLeavingConnection(leaving, integrationPins)))
    .orderBy(asc(integrationPins.spaceId))
    .limit(1);
  if (pin) {
    throw connectionPinned(refused(pin.spaceId), { layer: "admin_pin", level: "space", ...pin });
  }
  // The first space of `leaving` where an organization row names the leaving connection.
  const [orgPin] = await tx
    .select({ spaceId: sql<string>`lv.space_id`, agentPackageId: orgIntegrationPins.packageId })
    .from(orgIntegrationPins)
    .innerJoin(
      sql`${leavingRows(leaving)}`,
      sql`${orgIntegrationPins.connectionIds} @> ARRAY[lv.id]`,
    )
    .where(teamSpaceOf(orgIntegrationPins.orgId, sql`lv.space_id`))
    .orderBy(sql`lv.space_id`)
    .limit(1);
  if (orgPin) {
    throw connectionPinned(refused(orgPin.spaceId), {
      layer: "admin_pin",
      level: "organization",
      ...orgPin,
    });
  }
  const [spaceDefault] = await tx
    .select({ spaceId: spaceIntegrationDefaults.spaceId })
    .from(spaceIntegrationDefaults)
    .where(namesLeavingConnection(leaving, spaceIntegrationDefaults))
    .orderBy(asc(spaceIntegrationDefaults.spaceId))
    .limit(1);
  if (spaceDefault) {
    throw connectionPinned(refused(spaceDefault.spaceId), {
      layer: "org_default",
      level: "space",
      spaceId: spaceDefault.spaceId,
    });
  }
  const [orgDefault] = await tx
    .select({ spaceId: sql<string>`lv.space_id` })
    .from(orgIntegrationDefaults)
    .innerJoin(
      sql`${leavingRows(leaving)}`,
      sql`${orgIntegrationDefaults.connectionIds} @> ARRAY[lv.id]`,
    )
    .where(teamSpaceOf(orgIntegrationDefaults.orgId, sql`lv.space_id`))
    .orderBy(sql`lv.space_id`)
    .limit(1);
  if (orgDefault) {
    throw connectionPinned(refused(orgDefault.spaceId), {
      layer: "org_default",
      level: "organization",
      spaceId: orgDefault.spaceId,
    });
  }
}

/**
 * The organization layer naming the connection, or one matching `minted`, `null` for none: either
 * is in force in every team space, future ones included, so the connection keeps
 * `all_team_spaces`, and so does its minting client.
 */
async function orgLevelNaming(
  executor: DbOrTx,
  connection: { id: string; orgId: string } | { minted: SQL; orgId: string },
): Promise<ConnectionLock | null> {
  const c = integrationConnections;
  const levels = [
    [orgIntegrationPins, "admin_pin"],
    [orgIntegrationDefaults, "org_default"],
  ] as const;
  for (const [table, layer] of levels) {
    const [naming] = await executor
      .select({
        agentPackageId: "packageId" in table ? table.packageId : sql<null>`NULL`,
      })
      .from(table)
      .where(
        and(
          eq(table.orgId, connection.orgId),
          "id" in connection
            ? arrayContains(table.connectionIds, [connection.id])
            : sql`EXISTS (SELECT 1 FROM ${c} WHERE ${connection.minted}
                AND ${table.connectionIds} @> ARRAY[${c.id}])`,
        ),
      )
      .limit(1);
    if (naming) {
      return {
        layer,
        level: "organization",
        ...(naming.agentPackageId ? { agentPackageId: naming.agentPackageId } : {}),
      };
    }
  }
  return null;
}

/** 409 `connection_pinned` while {@link orgLevelNaming} finds a layer. */
export async function assertNoOrgLevelNames(
  executor: DbOrTx,
  connection: { id: string; orgId: string } | { minted: SQL; orgId: string },
  refused: string,
): Promise<void> {
  const layer = await orgLevelNaming(executor, connection);
  if (layer) throw connectionPinned(refused, layer);
}

/**
 * {@link lockIntegrationGovernances} for the member pins of `ownerIds` naming one of `connectionIds`, in
 * any space, and for `also`, in one batch: a writer about to lock those connections takes it first, the order a connection delete
 * takes ({@link schedulesByPinNaming}). A pin created after this read is locked late by
 * {@link forgetConnectionsInSpaces}: a deadlock with a schedule write is then detected by Postgres.
 */
export async function lockGovernanceOfPinsNaming(
  tx: Tx,
  connectionIds: readonly string[],
  ownerIds: readonly string[],
  also: readonly { spaceId: string; integrationId: string }[] = [],
) {
  const pins =
    connectionIds.length === 0 || ownerIds.length === 0
      ? []
      : await tx
          .select({ ...pinForgetColumns, userId: integrationPins.userId })
          .from(integrationPins)
          .where(
            and(
              inIds(integrationPins.userId, ownerIds),
              arrayOverlaps(integrationPins.connectionIds, [...connectionIds]),
            ),
          );
  await lockIntegrationGovernances(tx, [...pins, ...also]);
  return pins;
}

/** A connection's key in one space. */
function leavingKey(spaceId: string, connectionId: string): string {
  return `${spaceId}\u0000${connectionId}`;
}

/** Of `leaving`, the items whose owner still reaches the connection in the space: one statement. */
async function ownerStillReaches(
  tx: Tx,
  leaving: readonly ConnectionLeavingSpace[],
): Promise<Set<ConnectionLeavingSpace>> {
  const rows = await tx
    .select({ id: integrationConnections.id, spaceId: sql<string>`lv.space_id` })
    .from(integrationConnections)
    .innerJoin(sql`${leavingRows(leaving)}`, sql`lv.id = ${integrationConnections.id}`)
    .where(usableByItsOwnerIn(sql`lv.space_id`));
  const reached = new Set(rows.map((row) => leavingKey(row.spaceId, row.id)));
  return new Set(leaving.filter((item) => reached.has(leavingKey(item.inSpaceId, item.id))));
}

/**
 * The connections matching `minted` leaving `spaceIds`, where they are named: a connection scoped
 * to a space leaves it, an org-scoped one the team spaces and its owner's personal space; of those,
 * the spaces where a pin or a default (the organization's covering the space included) or a
 * schedule names it, the only rows a leaving touches.
 * One statement, whatever the number of connections and spaces.
 */
export async function connectionsLeavingWhereNamed(
  tx: Tx,
  minted: SQL,
  spaceIds: readonly string[],
): Promise<ConnectionLeavingSpace[]> {
  const c = integrationConnections;
  const named = (table: typeof integrationPins | typeof spaceIntegrationDefaults) =>
    sql`EXISTS (SELECT 1 FROM ${table} WHERE ${table.spaceId} = ${spaces.id}
      AND ${table.connectionIds} @> ARRAY[${c.id}])`;
  const rows = await tx
    .select({ id: c.id, userId: c.userId, endUserId: c.endUserId, inSpaceId: spaces.id })
    .from(c)
    .innerJoin(
      spaces,
      and(
        inIds(spaces.id, spaceIds),
        or(
          eq(c.spaceId, spaces.id),
          and(isNull(c.spaceId), or(isNull(spaces.ownerUserId), eq(spaces.ownerUserId, c.userId))),
        ),
      ),
    )
    .where(
      and(
        minted,
        or(
          named(integrationPins),
          named(spaceIntegrationDefaults),
          sql`EXISTS (SELECT 1 FROM ${orgIntegrationPins}
            WHERE ${orgIntegrationPins.connectionIds} @> ARRAY[${c.id}] AND ${orgPinCovers(spaces.id)})`,
          sql`EXISTS (SELECT 1 FROM ${orgIntegrationDefaults}
            WHERE ${orgIntegrationDefaults.connectionIds} @> ARRAY[${c.id}] AND ${orgDefaultCovers(spaces.id)})`,
          sql`EXISTS (SELECT 1 FROM ${schedules} WHERE ${schedules.spaceId} = ${spaces.id}
            AND ${scheduleOverridesName(c.id)})`,
        ),
      ),
    );
  return rows.flatMap((row) => {
    const owner = actorFromIds(row.userId, row.endUserId);
    return owner ? [{ id: row.id, owner, inSpaceId: row.inSpaceId }] : [];
  });
}

/**
 * Connections stop serving spaces (withdrawn from them, or their minting client narrowed), the reach
 * already written. In each space: the other actors' enabled schedules naming it are disabled, their
 * overrides kept; when its owner no longer reaches it there either, so are the owner's, and it
 * leaves the owner's member pins there (an emptied pin goes, disabling the schedules it leaves
 * unnamed, as a delete does). `ownerReach` `"lost"`: the owner cannot reach it there any more
 * (its minting client left the space), so nothing is re-checked. Set-based: the statements do not
 * grow with `leaving` or the pins. Returns the schedules disabled.
 */
export async function forgetConnectionsInSpaces(
  tx: Tx,
  leaving: readonly ConnectionLeavingSpace[],
  reason: ScheduleDisabledReason,
  ownerReach: "lost" | "recheck",
): Promise<string[]> {
  if (leaving.length === 0) return [];
  const kept =
    ownerReach === "lost"
      ? new Set<ConnectionLeavingSpace>()
      : await ownerStillReaches(tx, leaving);
  const lost = leaving.filter((item) => !kept.has(item));
  const lostOfUsers = lost.filter((item) => item.owner.type === "user");
  const pinWhere =
    lostOfUsers.length > 0
      ? sql`EXISTS (SELECT 1 FROM ${leavingRows(lostOfUsers)}
          WHERE lv.user_id = ${integrationPins.userId} AND lv.space_id = ${integrationPins.spaceId}
          AND ${integrationPins.connectionIds} @> ARRAY[lv.id])`
      : undefined;
  const pinColumns = { ...pinForgetColumns, userId: integrationPins.userId };
  const pinKeys = pinWhere ? await tx.select(pinColumns).from(integrationPins).where(pinWhere) : [];
  // Governance before the pin and schedule locks, as `schedulesByPinNaming` takes it.
  await lockIntegrationGovernances(tx, pinKeys);
  const pins = pinWhere
    ? await tx
        .select(pinColumns)
        .from(integrationPins)
        .where(pinWhere)
        .orderBy(
          asc(integrationPins.packageId),
          asc(integrationPins.integrationId),
          asc(integrationPins.id),
        )
        .for("update")
    : [];
  const pinScopes = pins.map((pin) => ({
    space_id: pin.spaceId,
    package_id: pin.agentPackageId,
    user_id: pin.userId,
  }));
  // One id-ordered statement: the schedules naming a connection there, and those an emptied pin
  // may leave unnamed.
  const rows = await tx
    .select({
      id: schedules.id,
      spaceId: schedules.spaceId,
      userId: schedules.userId,
      endUserId: schedules.endUserId,
      enabled: schedules.enabled,
      connectionOverrides: schedules.connectionOverrides,
    })
    .from(schedules)
    .where(
      or(
        sql`EXISTS (SELECT 1 FROM ${leavingRows(leaving)} WHERE lv.space_id = ${schedules.spaceId}
          AND ${scheduleOverridesName(sql`lv.id`)})`,
        pinScopes.length > 0 ? inPinScopes(pinScopes) : undefined,
      ),
    )
    .orderBy(asc(schedules.id))
    .for("update");
  const byKey = new Map(leaving.map((item) => [leavingKey(item.inSpaceId, item.id), item]));
  const disabled = rows
    .filter((row) =>
      Object.values(row.connectionOverrides ?? {})
        .flat()
        .some((connectionId) => {
          const item = byKey.get(leavingKey(row.spaceId, connectionId));
          if (!item) return false;
          return kept.has(item) ? isForeignNaming(row, item) : row.enabled;
        }),
    )
    .map((row) => row.id);
  await disableSchedules(tx, disabled, reason);
  // A pin drops only its owner's own connections lost there.
  const lostKeys = new Set(lostOfUsers.map((item) => leavingKey(item.inSpaceId, item.id)));
  const dropped = (pin: (typeof pins)[number], id: string) =>
    lostKeys.has(leavingKey(pin.spaceId, id)) &&
    byKey.get(leavingKey(pin.spaceId, id))!.owner.id === pin.userId;
  const nextOf = new Map(
    pins.map((pin) => [pin.id, pin.connectionIds.filter((id) => !dropped(pin, id))]),
  );
  const emptied = await rewriteConnectionSets(tx, integrationPins, pins, nextOf);
  const layers = emptied.map((pin) => pinLayer(pin, pin.userId));
  const mayName = await schedulesLayersMayName(layers, tx);
  disabled.push(
    ...(await disableSchedulesLeftUnnamedByLayers(
      tx,
      layers.map((layer, index) => ({ layer, scheduleIds: mayName[index]! })),
      reason,
    )),
  );
  return [...new Set(disabled)];
}

/**
 * Write each row of `rows` (pins or org defaults) its set in `nextOf`, deleting those it empties:
 * two statements, one bind parameter each. Returns the rows deleted.
 */
async function rewriteConnectionSets<R extends { id: string }>(
  tx: Tx,
  table: typeof integrationPins | typeof spaceIntegrationDefaults,
  rows: readonly R[],
  nextOf: ReadonlyMap<string, readonly string[]>,
): Promise<R[]> {
  const shrunk = rows.filter((row) => nextOf.get(row.id)!.length > 0);
  if (shrunk.length > 0) {
    const next = shrunk.map((row) => ({ id: row.id, next: nextOf.get(row.id) }));
    await tx.execute(sql`UPDATE ${table}
      SET connection_ids = ARRAY(SELECT jsonb_array_elements_text(u.next))::uuid[], updated_at = now()
      FROM jsonb_to_recordset(${JSON.stringify(next)}::jsonb) AS u(id uuid, next jsonb)
      WHERE ${table.id} = u.id`);
  }
  const emptied = rows.filter((row) => nextOf.get(row.id)!.length === 0);
  if (emptied.length > 0) {
    await tx.delete(table).where(
      inIds(
        table.id,
        emptied.map((row) => row.id),
      ),
    );
  }
  return emptied;
}

/** One of the owner's member pins naming the connection. */
interface PinForget {
  id: string;
  spaceId: string;
  agentPackageId: string;
  integrationId: string;
  connectionIds: string[];
  /** `connectionIds` without the connection; empty drops the pin. */
  nextConnectionIds: string[];
}

/** One of the owner's schedules whose `connection_overrides` name the connection. */
interface ScheduleForget {
  id: string;
  name: string | null;
  agentPackageId: string;
  /** The integrations whose set names the connection, by id, with that set's size today. */
  entries: { integrationId: string; connectionCount: number }[];
  /** Without the connection: an emptied set drops its integration, an emptied map is `null`. */
  nextOverrides: ConnectionOverrides | null;
  /** Enabled and a set empties: an unattended run must never fall back to another account. */
  disables: boolean;
}

/** What forgetting a connection rewrites: the delete applies it, the delete-impact preview shows it. */
interface ConnectionForgetPlan {
  pins: PinForget[];
  schedules: ScheduleForget[];
  /** Other actors' enabled schedules naming the connection: disabled, their overrides kept. */
  foreignScheduleIds: string[];
}

const pinForgetColumns = {
  id: integrationPins.id,
  spaceId: integrationPins.spaceId,
  agentPackageId: integrationPins.packageId,
  integrationId: integrationPins.integrationId,
  connectionIds: integrationPins.connectionIds,
};

/**
 * The rewrites forgetting connection `id` makes to its `owner`'s member pins and schedule overrides,
 * and the other actors' schedules it disables (their member pins keep the id and fail loudly).
 * `lock` takes the rows `FOR UPDATE`, pins then schedules in id order; `alsoLock` joins schedules to
 * that statement outside the plan; the filters narrow the pins and schedules.
 */
export async function planConnectionForget(
  executor: DbOrTx,
  connection: { id: string; owner: Actor },
  {
    lock = false,
    alsoLock,
    scheduleFilter,
    pinFilter,
  }: { lock?: boolean; alsoLock?: SQL; scheduleFilter?: SQL; pinFilter?: SQL } = {},
): Promise<ConnectionForgetPlan> {
  const { id, owner } = connection;
  const pinQuery = executor
    .select(pinForgetColumns)
    .from(integrationPins)
    .where(
      and(
        eq(integrationPins.userId, owner.id),
        arrayContains(integrationPins.connectionIds, [id]),
        pinFilter,
      ),
    )
    .orderBy(
      asc(integrationPins.packageId),
      asc(integrationPins.integrationId),
      asc(integrationPins.id),
    );
  // Every actor's schedules in one id-ordered statement (`schedules-naming-connection.ts`), split
  // below: the owner's are rewritten, the others' disabled.
  const inPlan = and(scheduleOverridesName(id), scheduleFilter);
  const scheduleQuery = executor
    .select({
      id: schedules.id,
      name: schedules.name,
      agentPackageId: schedules.packageId,
      createdAt: schedules.createdAt,
      userId: schedules.userId,
      endUserId: schedules.endUserId,
      enabled: schedules.enabled,
      connectionOverrides: schedules.connectionOverrides,
      inPlan: sql<boolean>`${inPlan}`,
    })
    .from(schedules)
    .where(or(inPlan, alsoLock))
    .orderBy(asc(schedules.id));
  const pinRows = await (lock ? pinQuery.for("update") : pinQuery);
  const lockedRows = await (lock ? scheduleQuery.for("update") : scheduleQuery);
  const scheduleRows = lockedRows.filter((row) => row.inPlan);
  const ownRows = scheduleRows
    .filter((row) => scheduleActorIs(row, owner))
    .sort(
      (a, b) =>
        codeUnitOrder(a.agentPackageId, b.agentPackageId) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        codeUnitOrder(a.id, b.id),
    );
  return {
    pins: pinRows.map((pin) => ({
      ...pin,
      nextConnectionIds: pin.connectionIds.filter((c) => c !== id),
    })),
    schedules: ownRows.map((row) => {
      const overrides = row.connectionOverrides ?? {};
      const kept = Object.entries(overrides).flatMap(([integrationId, ids]) => {
        if (!ids.includes(id)) return [[integrationId, ids] as const]; // `[]` (none) included
        const rest = ids.filter((c) => c !== id);
        return rest.length > 0 ? [[integrationId, rest] as const] : [];
      });
      return {
        id: row.id,
        name: row.name,
        agentPackageId: row.agentPackageId,
        entries: Object.entries(overrides)
          .filter(([, ids]) => ids.includes(id))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([integrationId, ids]) => ({ integrationId, connectionCount: ids.length })),
        nextOverrides: kept.length > 0 ? Object.fromEntries(kept) : null,
        disables: row.enabled && kept.length < Object.keys(overrides).length,
      };
    }),
    foreignScheduleIds: scheduleRows
      .filter((row) => isForeignNaming(row, connection))
      .map((row) => row.id),
  };
}

/**
 * Each connection's shares (explicit, and the team spaces `all_team_spaces` covers: `sharedInto`),
 * in `(connection_id, space_id)` order; an id with none is absent.
 */
export async function loadConnectionShares(
  executor: DbOrTx,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const shares = new Map<string, string[]>();
  if (ids.length === 0) return shares;
  const rows = await executor
    .select({ connectionId: integrationConnections.id, spaceId: spaces.id })
    .from(integrationConnections)
    .innerJoin(spaces, eq(spaces.orgId, integrationConnections.orgId))
    .where(
      and(
        inArray(integrationConnections.id, [...ids]),
        isNull(spaces.ownerUserId),
        sharedInto(spaces.id),
      ),
    )
    .orderBy(asc(integrationConnections.id), asc(spaces.id));
  for (const row of rows) {
    const list = shares.get(row.connectionId);
    if (list) list.push(row.spaceId);
    else shares.set(row.connectionId, [row.spaceId]);
  }
  return shares;
}

/** One reader's view of a row: the request space, the row's shares, and, for its owner, its bound spaces. */
interface ConnectionView {
  here: string | null;
  shares: readonly string[];
  /** Set for the row's owner only; `boundSpaceIds` `null`: a credential bound to no space. */
  owner: { boundSpaceIds: readonly string[] | null } | null;
}

/** `principal`'s {@link ConnectionView} of `row`. */
export function connectionViewOf(
  principal: ConnectionPrincipal,
  row: { userId: string | null; endUserId: string | null },
  here: string | null,
  shares: readonly string[],
): ConnectionView {
  return {
    here,
    shares,
    owner: actorOwns(principal.actor, row) ? { boundSpaceIds: boundSpacesOf(principal) } : null,
  };
}

/** Where a row reaches for one reader: `shared_here`; for its owner, its reach, access and origin. */
export function connectionReach(
  row: Pick<
    typeof integrationConnections.$inferSelect,
    "spaceId" | "originSpaceId" | "allTeamSpaces"
  >,
  view: ConnectionView,
): ConnectionReach {
  const bound = view.owner?.boundSpaceIds ?? null;
  const seen = (ids: readonly (string | null)[]) =>
    ids.filter((id): id is string => id !== null && (bound === null || bound.includes(id)));
  return {
    scope: row.spaceId === null ? "org" : "space",
    spaceId: row.spaceId,
    shared_here: view.here !== null && view.shares.includes(view.here),
    ...(view.owner
      ? {
          shared_space_ids: seen(view.shares),
          // With the axis off, the spaces reached are exactly the shares.
          access: {
            all_team_spaces: row.allTeamSpaces,
            space_ids: row.allTeamSpaces ? [] : seen(view.shares),
          },
          origin_space_id: seen([row.originSpaceId])[0] ?? null,
        }
      : {}),
  };
}

/** The one wire serializer of an `integration_connections` row; only the owner sees identity claims. */
export function serializeIntegrationConnection(
  row: typeof integrationConnections.$inferSelect,
  view: ConnectionView,
): IntegrationConnectionSummary {
  if (row.userId && row.endUserId) {
    // DB check constraint rules this out; guard against drift.
    throw new Error("integration_connections row has both userId and endUserId set");
  }
  return {
    id: row.id,
    integration_package_id: row.integrationId,
    auth_key: row.authKey,
    account_id: row.accountId,
    identity_claims: view.owner
      ? ((row.identityClaims as Record<string, unknown> | null) ?? null)
      : null,
    scopes_granted: row.scopesGranted,
    ...(view.owner ? { requested_scopes: row.requestedScopes } : {}),
    needs_reconnection: row.needsReconnection,
    needs_reconnection_cause: row.needsReconnectionCause,
    needs_reconnection_at: row.needsReconnectionAt?.toISOString() ?? null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    owner_type: row.userId ? "user" : "end_user",
    owner_id: (row.userId ?? row.endUserId)!,
    label: row.label,
    ...connectionReach(row, view),
    // The minting client (system id or `integration_oauth_clients.id`); null for non-oauth2.
    client_ref: row.clientRef,
    variables: row.variables ?? null,
    reconnected_at: row.reconnectedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** What a reconnect shows of the connection it renews; keyed by id alone — the caller checked ownership. */
export async function getReconnectedConnection(
  connectionId: string,
): Promise<{ label: string; accountId: string; variables: Record<string, string> | null } | null> {
  const [row] = await db
    .select({
      label: integrationConnections.label,
      accountId: integrationConnections.accountId,
      variables: integrationConnections.variables,
    })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId))
    .limit(1);
  return row ?? null;
}

// ─────────────────────────────────────────────
// Aggregate views for the marketplace UI
// ─────────────────────────────────────────────

export interface ToolSnapshotSummary {
  connection_id: string | null;
  listed_at: string;
  truncated: boolean;
  added: number;
  missing: number;
  modified: number;
}

/** The most recent snapshot, with what the catalog says of the tools it listed. */
function summariseToolSnapshot(
  snapshots: readonly ToolSnapshot[],
  catalog: readonly EffectiveToolEntry[],
): ToolSnapshotSummary | null {
  const latest = snapshots.reduce<ToolSnapshot | null>(
    (best, s) => (best === null || s.listedAt > best.listedAt ? s : best),
    null,
  );
  if (latest === null) return null;
  return {
    connection_id: latest.connectionId,
    listed_at: latest.listedAt.toISOString(),
    truncated: latest.truncated,
    added: catalog.filter((e) => e.origin === "listed" && e.status !== "blocked").length,
    missing: catalog.filter((e) => e.status === "missing").length,
    modified: catalog.filter((e) => e.modified).length,
  };
}

/**
 * The snapshot targets that judge a space's tool catalog: the one shared target of an
 * unauthenticated integration, otherwise the caller's listed connections, plus the shared target
 * when the connection is optional (a listing without a credential writes it).
 */
export function toolSnapshotConnectionIds(
  manifest: IntegrationManifest,
  connections: readonly { id: string }[],
): (string | null)[] {
  if (isUnauthenticatedIntegration(manifest)) return [null];
  const ids = connections.map((c) => c.id);
  return isConnectionOptional(manifest) ? [null, ...ids] : ids;
}

/** Marketplace detail view: the manifest and the per-auth status for the calling actor. */
export async function getIntegrationAuthStatuses(
  scope: SpaceScope,
  packageId: string,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
  /** What the caller may reach outside a run (`reachOutsideRunIfPermitted`). */
  reach: ReachOutsideRun,
): Promise<{
  manifest: IntegrationManifest;
  auths: IntegrationAuthStatus[];
  /** The agent-facing tool catalog as this space can use it ({@link loadEffectiveToolCatalog}). */
  tool_catalog: EffectiveToolEntry[];
  /** The latest listing of the server behind it, summarised; `null` when none was recorded. */
  tool_snapshot: ToolSnapshotSummary | null;
  /** AFPS §4.4: the tools an agent inherits without a `tools` selection; `undefined` when none. */
  default_tools: readonly string[] | "*" | undefined;
  /** AFPS §7.8, verbatim: gates the editor's "include all upstream tools" toggle. */
  allow_undeclared_tools: boolean;
  /** The space's own block of members' own connections. */
  block_user_connections: boolean;
  /** The organization's own settings that the space inherits and cannot lift. */
  organization: { block_user_connections: boolean };
  /**
   * The platform's own OAuth callback, from the helper connect uses. Not always the effective
   * redirect: a registered client's `redirect_uri` wins, so a consumer naming the URI to register
   * resolves the default client's first (a mismatch is the most common connect failure).
   */
  platform_redirect_uri: string;
  /** What an unnamed proxy call outside a run gets for this caller ({@link proxyConnectionVerdict}). */
  proxy_connection: Awaited<ReturnType<typeof proxyConnectionVerdict>>;
}> {
  await assertSpaceInScope(scope);
  const manifest = await loadManifestOrThrow(scope, packageId);
  const authsMap = manifest.auths ?? {};

  const oauthClients = await readOAuthClientRegistrations(
    scope.orgId,
    [packageId],
    [scope.spaceId],
  );
  const allConnections = await listIntegrationConnections(scope, packageId, caller, orgRole);
  const levels = await readPackageSettingLayers(scope, packageId);
  const { catalog: toolCatalog, snapshots } = await loadEffectiveToolCatalog({
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    packageId,
    manifest,
    connectionIds: toolSnapshotConnectionIds(manifest, allConnections),
  });
  const integrationRequired = declaredConnectionRequirement(manifest) === "required";
  const auths: IntegrationAuthStatus[] = Object.entries(authsMap).map(([key, rawAuth]) => {
    const auth = rawAuth as AfpsManifestAuth;
    const resource = auth.resource ?? null;
    const keyConnections = allConnections.filter((c) => c.auth_key === key);
    return {
      auth_key: key,
      type: auth.type,
      required: integrationRequired || appstrateAuthRequired(auth),
      scopes: defaultConnectionScopes(manifest, key),
      resource,
      connections: keyConnections,
      // Usable connections, shared ones included (`listIntegrationConnections`): under
      // `block_user_connections` a shared connection is a member's only path to a run.
      // Agent-agnostic: a run's readiness is `validateInlineRun`'s.
      ready: keyConnections.some((c) => !c.needs_reconnection),
      ...authClientFlags(packageId, manifest, key, auth, oauthClients),
    };
  });

  return {
    manifest,
    auths,
    tool_catalog: toolCatalog,
    tool_snapshot: summariseToolSnapshot(snapshots, toolCatalog),
    default_tools: readDefaultTools(manifest),
    allow_undeclared_tools: allowsUndeclaredTools(manifest),
    block_user_connections: levels.space?.blockUserConnections ?? false,
    organization: { block_user_connections: levels.organization?.blockUserConnections ?? false },
    platform_redirect_uri: integrationCallbackUrl(),
    proxy_connection: await proxyConnectionVerdict(
      packageId,
      manifest,
      {
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        actor: caller.principal.actor,
        reach,
      },
      auths,
    ),
  };
}

/** The auth every connect flow acts on, with its published manifest ({@link readIntegrationManifestForConnect}). */
export async function readIntegrationAuth(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
): Promise<{
  manifest: IntegrationManifest;
  /** The published version `manifest` was read from (`null`: system integration or draft). */
  bundleVersion: string | null;
  auth: NonNullable<IntegrationManifest["auths"]>[string];
}> {
  const { manifest, version } = await loadConnectManifestOrThrow(scope, packageId);
  return { manifest, bundleVersion: version, auth: lookupAuth(manifest, authKey) };
}

// ─────────────────────────────────────────────
// Type guard for the integration-scoped routes
// ─────────────────────────────────────────────

/**
 * Refuse a package that is not an integration placed here (the catalogue rule, placement included):
 * an id this space cannot reach is the 404 of a missing id, never a type refusal revealing a
 * package homed elsewhere (RBAC spec §3.6).
 */
export async function assertIsIntegration(scope: SpaceScope, packageId: string): Promise<void> {
  const [row] = await db
    .select({ type: packages.type })
    .from(packages)
    .where(
      and(
        eq(packages.id, packageId),
        orgOrSystemFilter(scope.orgId),
        notEphemeralFilter(),
        placedSql(scope.spaceId),
      ),
    )
    .limit(1);
  if (!row) {
    throw notFound(`Package '${packageId}' not found in this organization`);
  }
  if (row.type !== "integration") {
    throw conflict(
      "wrong_package_type",
      `Package '${packageId}' is type '${row.type}', not 'integration'`,
    );
  }
}
