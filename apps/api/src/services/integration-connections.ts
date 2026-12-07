// SPDX-License-Identifier: Apache-2.0

/**
 * Integration connection layer, the write side of `/api/integrations/*`: OAuth2 client
 * registration (space and org, `integration_oauth_clients`, the secret v1-envelope encrypted), the
 * connection writers (`integration_connections`, v2 envelope; the acquisition flows live in
 * `services/connect/*-strategy.ts`), and the lookups of the UI and the runtime resolvers. Client
 * provisioning at connect time lives in `integration-oauth-provisioning.ts`.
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
  ne,
  or,
  sql,
  type SQL,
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
  integrationConnectionShares,
  integrationOauthClientSpaces,
  integrationOauthClients,
  integrationOrgDefaults,
  integrationPins,
  packages,
  schedules,
  spaces,
} from "@appstrate/db/schema";
import {
  encryptCredentials,
  encryptCredentialEnvelope,
  decryptCredentials,
  decryptCredentialsToStringMap,
} from "@appstrate/connect";
import type { CredentialDeathCause } from "@appstrate/core/sidecar-types";
import {
  announceCredentialNeedsReconnection,
  announceRequestedScopes,
} from "./credential-reconnection.ts";
import { issuerOfClientMetadataDocumentRef } from "../lib/integration-client-metadata.ts";
import {
  listSystemIntegrationClientsFor,
  resolveSystemClientForAuth,
} from "./integration-client-registry.ts";
import { isActiveHere, placementVia, type PlacementVia } from "./package-activation.ts";
import {
  listOffersReachingSpace,
  placementReadFilter,
  placementRowJoin,
} from "./package-placement.ts";
import {
  isUniqueViolation,
  isUuid,
  lockOrganizationRow,
  type DbOrTx,
  type Tx,
} from "../lib/db-helpers.ts";
import {
  clientActions,
  clientReachesSpaceSql,
  hasOrgAxis,
  loadChosenSpaces,
  reachedSpaceIds,
  reachesEverySpace,
  type ClientAccess,
  clientInOrg,
  type ClientActions,
  type ClientGovernor,
} from "./oauth-client-reach.ts";
import { loadReachSpaces, reachesSpace, type ReachSpace } from "./space-reach.ts";
import { nextScheduleVersion } from "../lib/schedule-version.ts";
import { logger } from "../lib/logger.ts";
import {
  decryptForDisplay,
  decryptStoredCredential,
  encryptionKeyUnavailable,
  KEY_UNAVAILABLE,
} from "../lib/stored-credential.ts";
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
  allTeamSpaceIds,
  connectionActions,
  meConnectionAuthorityFilter,
  OLDEST_FIRST,
  ownRowInSpace,
  ownUsableInSpace,
  sharedInto,
  usableByAnyUserInSpace,
  usableInSpace,
  type ConnectionCaller,
} from "./connection-reach.ts";
import { shareableSpaces } from "./connection-shares.ts";
import {
  authClientFlags,
  readOAuthClientRegistrations,
  reconnectMethods,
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
import {
  integrationCallbackUrl,
  authorizationServerTag,
  taggedCallbackOf,
} from "../lib/integration-callback-url.ts";
import { CONNECTION_LABEL_MAX, toMintedLabel } from "../lib/connection-label.ts";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import type { Actor, AuthorizationServerBinding, ResolvedOAuthClient } from "@appstrate/connect";
import {
  appstrateAuthRequired,
  defaultConnectionScopes,
  PLACEHOLDER_ACCOUNT_ID,
  acquiresByConnectLogin,
  displayAccountId,
  allowsUndeclaredTools,
  isUnauthenticatedIntegration,
  partitionScopesByAuthCatalog,
  readDefaultTools,
  type ConnectionCandidate,
  type ConnectionOverrides,
  type ConnectionResolutionError,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { ConnectionReach } from "@appstrate/shared-types";
import { loadEffectiveToolCatalog, type EffectiveToolEntry } from "./integration-tool-catalog.ts";
import type { ToolSnapshot } from "./integration-tool-snapshot-reads.ts";
import type { ConnectionVariables } from "./connect/connection-variables.ts";
import { connectionVariablesOf, sameConnectionVariables } from "../lib/connection-identity.ts";
import {
  hasPerConnectionAuthServer,
  toSupportedTokenEndpointAuthMethod,
  usesAutoProvisionedClient,
} from "./integration-manifest-helpers.ts";
import { resolveConnectionOwnerNames } from "./integration-connection-owner-names.ts";
import {
  disableForeignSchedules,
  disableSchedules,
  isForeignNaming,
  scheduleActorIs,
  scheduleOverridesName,
  schedulesNamingAny,
} from "./schedules-naming-connection.ts";
import {
  disableSchedulesLeftUnnamed,
  pinLayer,
  schedulesLayerMayName,
} from "./schedules-named-by-layer.ts";
import { lockIntegrationGovernance } from "./integration-pins-service.ts";
import {
  actorIdentityOf,
  candidateOf,
  isUserConnectionCreationBlocked,
  proxyRequirement,
  resolveConnections,
  toLaunchOverrides,
  translateResolutionError,
} from "./integration-connection-resolver.ts";
import {
  listOrgDefaultsForResolver,
  type OrgDefaultPick,
} from "./integration-org-defaults-service.ts";
import { requireRunBoundMember } from "../lib/run-bound-connection.ts";
import type { AfpsManifestAuth } from "./integration-manifest-helpers.ts";
import type { IntegrationAuthStatus } from "@appstrate/shared-types";
import {
  readIntegrationManifestForConnect,
  readIntegrationManifestForProxy,
  governingIntegrationManifest,
  readPublishedIntegrationManifests,
} from "./integration-service.ts";
import { assertSpaceInScope } from "./spaces.ts";
import { updateSpacePackage } from "./space-packages.ts";
import { recordAudit, trackAudit } from "./audit.ts";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export type { IntegrationConnection as IntegrationConnectionSummary } from "@appstrate/shared-types";

import type {
  IntegrationConnection as IntegrationConnectionSummary,
  IntegrationOAuthClient,
} from "@appstrate/shared-types";

/**
 * A client record with its credentials: project with {@link toPublicClient} before responding. On a
 * row that adopted a system client, `client_id` and `clientSecret` are that client's, read from the
 * registry, and `client_id` is a deployment secret: it never leaves through this shape.
 */
export interface IntegrationOAuthClientWithSecret extends IntegrationOAuthClient {
  /** Row PK — the connection's `client_ref` when this client mints it. */
  id: string;
  clientSecret: string;
  /** Whether this row is its org's default (`is_default`); a space row is never flagged. */
  isDefault: boolean;
  /** `true` for a DCR-minted machine client (remote MCP public client). */
  autoProvisioned: boolean;
  /** The server an auto-provisioned client is registered at and bound to (AFPS §7.3). */
  issuer: string | null;
  /** The secret is under a key id the keyring lacks: connecting answers a 503. */
  secretKeyUnavailable: boolean;
  /** The row adopts a system client the deployment no longer declares for this auth. */
  systemClientUnavailable: boolean;
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function lookupAuth(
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
  /** The row's own scope (`spaceId` `null`: org level): it picks the OAuth client tiers refresh may use. */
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
  /** `null`: the row serves its whole org, so its reconnect resolves no space client. */
  spaceId: string | null;
  scopesGranted: string[];
}

/**
 * Authorize a credential write before the interactive, direct or run-offered connect flow starts.
 * An existing connection must be the caller's own in the requested scope. Only a creation is
 * subject to the space's block, which an integration governor may override.
 */
export async function connectTarget(
  input: { spaceId: string; integrationId: string; authKey: string; connectionId?: string },
  writer: { actor: Actor; delegated: boolean; canConfigure: boolean },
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
  if (
    !writer.canConfigure &&
    (await isUserConnectionCreationBlocked(input.spaceId, input.integrationId))
  ) {
    throw new ApiError({
      status: 403,
      code: "connection_blocked_by_admin",
      title: "Connection Blocked by Admin",
      detail: `Creation of personal connections to '${input.integrationId}' is disabled by an admin of this space. Use the shared connection instead.`,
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

/** The client a reconnect would stamp does not reach a space where the connection is used. */
function clientReachTooNarrow(clientRef: string, spaceIds: readonly string[]): ApiError {
  return new ApiError({
    status: 409,
    code: "client_reach_too_narrow",
    title: "OAuth Client Reach Too Narrow",
    detail: `OAuth client '${clientRef}' does not serve every space this connection is used in: widen the client's access, or withdraw the connection from those spaces first.`,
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
   * The space's org defaults, when the caller already read them (the detail's verdict): outside a
   * run they are then not read again. Never mutated.
   */
  orgDefaults?: Record<string, OrgDefaultPick>;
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
 */
async function selectConnection(
  packageId: string,
  manifest: IntegrationManifest,
  namedConnectionId: string | null,
  context: ConnectionSelectionContext,
): Promise<{ row: ResolvedConnectionRow | null; notConnected?: ResolutionFieldError }> {
  let named = namedConnectionId?.toLowerCase() ?? null;
  const identity = actorIdentityOf(context.actor);
  const candidatesOf = (set: readonly SelectableRow[]) =>
    set.map((r) => candidateOf(identity, r, []));
  const { run, reach } = context;
  const param = connectionParam(context.naming);
  let rows: SelectableRow[];
  // A run's bound set passed governance at kickoff, and the `own` reach skips every layer.
  let orgDefaults: Record<string, OrgDefaultPick> | null = null;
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
    const spaceDefaults = context.orgDefaults
      ? { ...context.orgDefaults }
      : await listOrgDefaultsForResolver(context.spaceId);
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
      orgDefaults = spaceDefaults;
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

  const { resolved, errors } = resolveConnections({
    requirements: [proxyRequirement(packageId, manifest, context.tool)],
    accessibleConnections: rows,
    pins: [],
    orgDefaults,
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
  const orgDefaults = await listOrgDefaultsForResolver(context.spaceId);
  const proxyRead = await readIntegrationManifestForProxy(packageId, context.orgId, null);
  if (!proxyRead.ok && proxyRead.failure.kind === "not_published") {
    return { status: "not_published", imposed: orgDefaults[packageId]?.enforce === true };
  }
  const { status, imposed, connectionId } = await proxyConnectionOutcome(packageId, manifest, {
    ...context,
    orgDefaults,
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
    orgDefaults: Record<string, OrgDefaultPick>;
  },
): Promise<{
  status: ProxyConnectionStatus;
  imposed: boolean;
  connectionId?: string;
  refusal?: ResolutionFieldError;
}> {
  const { orgDefaults, reach } = context;
  const imposed = orgDefaults[packageId]?.enforce === true;
  if (isUnauthenticatedIntegration(manifest)) return { status: "not_required", imposed };
  // The proxy route admits neither: nothing is selected for such a caller.
  if (reach === null) return { status: "not_permitted", imposed };
  if (reach === "closed") return { status: "proxy_closed", imposed };
  const selection = { spaceId: context.spaceId, actor: context.actor, reach, orgDefaults };
  return selectConnection(packageId, manifest, null, selection).then(
    ({ row, notConnected }) =>
      row
        ? { status: "ready" as const, imposed, connectionId: row.id }
        : { status: "none" as const, imposed, ...(notConnected ? { refusal: notConnected } : {}) },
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
  const orgDefaults = await listOrgDefaultsForResolver(context.spaceId);
  return mapWithConcurrency([...manifests], VERDICT_CONCURRENCY, async ([id, manifest]) => ({
    integrationId: id,
    manifest,
    ...(await proxyConnectionOutcome(id, manifest, { ...context, orgDefaults })),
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
  context: { spaceId: string; actor: Actor },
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

/** An integration's activation in a space; `blockUserConnections` is `false` without a row. */
interface IntegrationActivation {
  active: boolean;
  /** Why the integration is placed in the space (`placementVia`); `null`: it is not placed there. */
  via: PlacementVia | null;
  blockUserConnections: boolean;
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
    })
    .from(packages)
    .leftJoin(spacePackages, placementRowJoin(packages.id, spaceId))
    .where(inArray(packages.id, packageIds as string[]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const offered = await listOffersReachingSpace(spaceId, packageIds);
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
      active: isActiveHere(pkg, row),
      via: placementVia(pkg, spaceId, row),
      blockUserConnections: found?.blockUserConnections === true,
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
// OAuth client registration (admin)
// ─────────────────────────────────────────────

type IntegrationOAuthClientRow = typeof integrationOauthClients.$inferSelect;

/** The access columns of `row`, with its chosen spaces. */
function accessOf(row: IntegrationOAuthClientRow, spaceIds: readonly string[]) {
  return {
    home_space_id: row.homeSpaceId,
    personal_spaces: row.personalSpaces,
    all_team_spaces: row.allTeamSpaces,
    space_ids: [...spaceIds],
  };
}

/**
 * Project a client row, decrypting `client_secret`. A decrypt failure does not throw — the admin
 * list must still load to fix the row — but yields an empty secret beside `has_client_secret: true`;
 * acting on the client is refused by `assertConnectClientUsable` (503 or 403).
 */
function projectClientWithSecret(
  row: IntegrationOAuthClientRow,
  spaceIds: readonly string[],
): IntegrationOAuthClientWithSecret {
  if (row.systemClientRef !== null) return projectAdoptedClient(row, row.systemClientRef, spaceIds);
  // A public client stores no ciphertext at all, so there is nothing to decrypt.
  const stored =
    row.clientSecretEncrypted === ""
      ? null
      : decryptForDisplay(
          () => decryptCredentials<{ client_secret?: string }>(row.clientSecretEncrypted),
          { packageId: row.integrationId, authKey: row.authKey, clientId: row.id },
        );
  const secretKeyUnavailable = stored === KEY_UNAVAILABLE;
  // Unreadable: "" here, while `has_client_secret` below still reads the column.
  const secret = stored && stored !== KEY_UNAVAILABLE ? (stored.client_secret ?? "") : "";
  return {
    id: row.id,
    ...accessOf(row, spaceIds),
    integration_package_id: row.integrationId,
    auth_key: row.authKey,
    client_id: row.clientId,
    client_id_fingerprint: null,
    last_refresh_error: row.lastRefreshError,
    last_refresh_error_at: row.lastRefreshErrorAt?.toISOString() ?? null,
    clientSecret: secret,
    // From the column, never from the decrypt: an unreadable secret is not an absent one, and
    // `assertConnectClientUsable` stops the row rather than send it as public.
    has_client_secret: row.clientSecretEncrypted.length > 0,
    // `null`: the manifest's method applies; never re-derived from the secret.
    token_endpoint_auth_method: row.tokenEndpointAuthMethod ?? null,
    redirect_uri: row.redirectUri,
    isDefault: row.isDefault,
    autoProvisioned: row.autoProvisioned,
    issuer: row.issuer,
    secretKeyUnavailable,
    system_client_ref: null,
    systemClientUnavailable: false,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Project a row that adopted a system client: its credentials are the registry's, re-validated
 * against the row's own `(integration, auth)` so an operator reshuffling `SYSTEM_INTEGRATIONS`
 * never lends one integration another's client. An id the registry no longer serves for this auth
 * leaves the row listed and unusable (`assertConnectClientUsable`).
 */
function projectAdoptedClient(
  row: IntegrationOAuthClientRow,
  systemClientRef: string,
  spaceIds: readonly string[],
): IntegrationOAuthClientWithSecret {
  const system = resolveSystemClientForAuth(systemClientRef, row.integrationId, row.authKey);
  return {
    id: row.id,
    ...accessOf(row, spaceIds),
    integration_package_id: row.integrationId,
    auth_key: row.authKey,
    client_id: system?.clientId ?? null,
    client_id_fingerprint: system ? fingerprintSystemClientId(system.clientId) : null,
    last_refresh_error: row.lastRefreshError,
    last_refresh_error_at: row.lastRefreshErrorAt?.toISOString() ?? null,
    clientSecret: system?.clientSecret ?? "",
    has_client_secret: system?.clientSecret !== undefined,
    // The entry's declaration, `null` when it defers to the manifest; never inferred.
    token_endpoint_auth_method: system?.tokenEndpointAuthMethod ?? null,
    redirect_uri: null,
    isDefault: row.isDefault,
    autoProvisioned: false,
    issuer: null,
    secretKeyUnavailable: false,
    system_client_ref: systemClientRef,
    systemClientUnavailable: system === null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Project `rows`, reading their chosen spaces in one query. */
async function projectClients(
  rows: readonly IntegrationOAuthClientRow[],
  executor: DbOrTx = db,
): Promise<IntegrationOAuthClientWithSecret[]> {
  const chosen = await loadChosenSpaces(
    rows.map((row) => row.id),
    executor,
  );
  return rows.map((row) => projectClientWithSecret(row, chosen.get(row.id) ?? []));
}

async function projectClient(
  row: IntegrationOAuthClientRow,
  executor: DbOrTx = db,
): Promise<IntegrationOAuthClientWithSecret> {
  return (await projectClients([row], executor))[0]!;
}

/**
 * Project a `…WithSecret` record into the public wire shape: drops the secret, and an adopted
 * system client's `client_id` (its fingerprint stands for it).
 */
export function toPublicClient(client: IntegrationOAuthClientWithSecret): IntegrationOAuthClient {
  const {
    clientSecret: _clientSecret,
    isDefault: _isDefault,
    autoProvisioned: _auto,
    issuer: _issuer,
    secretKeyUnavailable: _secretKeyUnavailable,
    systemClientUnavailable: _systemClientUnavailable,
    ...rest
  } = client;
  return { ...rest, client_id: publicClientId(client) };
}

/** The `client_id` a response may carry: an adopted platform client's is a deployment secret, so `null`. */
function publicClientId(client: IntegrationOAuthClientWithSecret): string | null {
  return client.system_client_ref === null ? client.client_id : null;
}

/** A client's reach row, as `oauth-client-reach.ts` reads it. */
function reachRow(client: IntegrationOAuthClientWithSecret) {
  return {
    homeSpaceId: client.home_space_id,
    personalSpaces: client.personal_spaces,
    allTeamSpaces: client.all_team_spaces,
    spaceIds: client.space_ids,
    autoProvisioned: client.autoProvisioned,
    systemClientRef: client.system_client_ref,
  };
}

/**
 * Where a client list reads from: a space (the clients reaching it, its own choice), or the
 * organization (every client of the org, its default).
 */
type ClientListScope = SpaceScope | OrgScope;

function isSpaceScope(scope: ClientListScope): scope is SpaceScope {
  return "spaceId" in scope;
}

/** The clients of `(orgId, packageId, authKey)`. */
export function orgAuthClients(orgId: string, packageId: string, authKey: string): SQL {
  return and(
    eq(integrationOauthClients.orgId, orgId),
    eq(integrationOauthClients.integrationId, packageId),
    eq(integrationOauthClients.authKey, authKey),
  )!;
}

/** The client `clientId` of `packageId` in `orgId`, wherever it is homed. */
function clientByIdFilter(orgId: string, packageId: string, clientId: string): SQL {
  return and(
    eq(integrationOauthClients.orgId, orgId),
    eq(integrationOauthClients.integrationId, packageId),
    eq(integrationOauthClients.id, clientId),
  )!;
}

/** The org's default space: the home of a client created for the whole organization. */
async function defaultSpaceOf(orgId: string, executor: DbOrTx = db): Promise<string> {
  const [row] = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), eq(spaces.isDefault, true)))
    .limit(1);
  if (!row) {
    throw conflict(
      "organization_has_no_default_space",
      "This organization has no default space to home an organization OAuth client in.",
    );
  }
  return row.id;
}

async function assertListScope(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
): Promise<void> {
  if (isSpaceScope(scope)) return assertSpaceInScope(scope);
  assertClientAuth(await loadManifestOrThrow(scope, packageId), authKey);
}

/** oauth2 auths only; a manual client on a DCR auth would shadow auto-registration. */
function assertClientAuth(
  manifest: IntegrationManifest,
  authKey: string,
  autoProvisioned = false,
): void {
  const auth = lookupAuth(manifest, authKey) as AfpsManifestAuth;
  if (auth.type !== "oauth2") {
    throw invalidRequest(
      `Auth '${authKey}' is type '${auth.type}', not oauth2: it has no OAuth clients`,
    );
  }
  if (!autoProvisioned && hasPerConnectionAuthServer(manifest, auth)) {
    throw invalidRequest(
      `Integration '${manifest.name}' auth '${authKey}' chooses its authorization server per connection, so its OAuth client is provisioned automatically for each server (client metadata document or DCR); a manual client, bound to one server, must not be registered.`,
    );
  }
  if (!autoProvisioned && usesAutoProvisionedClient(manifest, auth)) {
    throw invalidRequest(
      `Integration '${manifest.name}' auth '${authKey}' provisions its OAuth client automatically at connect time (client metadata document or DCR); a manual client must not be registered. Connect without supplying credentials, or delete the existing client to restore auto-registration.`,
    );
  }
}

/**
 * The clients `scope` sees, decrypted, oldest-first: for a space, those reaching it; for the
 * organization, all of them. `selectable`: the manual rows only — an auto-provisioned one is found
 * by {@link getAutoProvisionedClient} alone, even once its auth turned classic; `all` adds them.
 */
async function loadScopeClients(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  rows: "selectable" | "all" = "selectable",
  executor: DbOrTx = db,
): Promise<IntegrationOAuthClientWithSecret[]> {
  const found = await executor
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(scope.orgId, packageId, authKey),
        isSpaceScope(scope) ? clientReachesSpaceSql(scope.spaceId) : undefined,
        rows === "selectable" ? eq(integrationOauthClients.autoProvisioned, false) : undefined,
      ),
    )
    .orderBy(asc(integrationOauthClients.createdAt), asc(integrationOauthClients.id));
  return projectClients(found, executor);
}

/**
 * The client a space chose as its default for `(packageId, authKey)`, or `null` when it inherits.
 * The choice lives on the placement row: withdrawing the placement (`withdrawPlacement`) deletes it
 * with the row, and the space inherits again.
 */
async function readSpaceChoice(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
  executor: DbOrTx = db,
): Promise<string | null> {
  const [row] = await executor
    .select({
      clientId: sql<string | null>`${spacePackages.oauthClientDefaults} ->> ${authKey}::text`,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(
      and(
        eq(spaces.orgId, scope.orgId),
        eq(spacePackages.spaceId, scope.spaceId),
        eq(spacePackages.packageId, packageId),
      ),
    )
    .limit(1);
  return row?.clientId ?? null;
}

/** The two defaults of a space's auth: its own choice, and the org default it inherits. */
interface ClientDefaults {
  spaceChoice: IntegrationOAuthClientWithSecret | null;
  orgDefault: IntegrationOAuthClientWithSecret | null;
  /** Whether manual clients reach the space. */
  spaceHasOwnClients: boolean;
}

/**
 * The defaults among `reaching` (the manual clients {@link loadScopeClients} returned): the row
 * flagged `is_default` (which reaches every space), and the one `choiceId` names. The effective
 * default of a space is `spaceChoice ?? orgDefault`.
 */
function defaultsOf(
  reaching: readonly IntegrationOAuthClientWithSecret[],
  choiceId: string | null,
): Omit<ClientDefaults, "spaceHasOwnClients"> {
  const spaceChoice = choiceId === null ? null : (reaching.find((c) => c.id === choiceId) ?? null);
  // Narrowing a client out of a space, and deleting one, clear the choices naming it in the same
  // transaction: one naming no client reaching this space is a corrupted map, not an inheritance.
  if (choiceId !== null && spaceChoice === null) {
    throw new Error(
      `space client default names OAuth client '${choiceId}', which does not reach it`,
    );
  }
  return { spaceChoice, orgDefault: reaching.find((c) => c.isDefault) ?? null };
}

/** A space's defaults for a connect: its choice and the org default, among the manual clients reaching it. */
export async function loadConnectDefaults(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
): Promise<ClientDefaults> {
  const reaching = await loadScopeClients(scope, packageId, authKey);
  return {
    ...defaultsOf(reaching, await readSpaceChoice(scope, packageId, authKey)),
    spaceHasOwnClients: reaching.some((c) => !c.isDefault),
  };
}

/** The auto-provisioned client of `(packageId, authKey, issuer)` (at most one, `idx_ioc_one_auto`). */
export async function getAutoProvisionedClient(
  org: OrgScope,
  packageId: string,
  authKey: string,
  issuer: string | null,
  executor: DbOrTx = db,
): Promise<IntegrationOAuthClientWithSecret | null> {
  const [row] = await executor
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(org.orgId, packageId, authKey),
        eq(integrationOauthClients.autoProvisioned, true),
        issuer === null
          ? isNull(integrationOauthClients.issuer)
          : eq(integrationOauthClients.issuer, issuer),
      ),
    )
    .limit(1);
  return row ? projectClient(row, executor) : null;
}

/**
 * Serialise every client write of `(org, integration, auth)` (create, adopt, access change, delete,
 * set default): the "has a default" and "other clients" reads below it then hold until commit, so
 * the organization never ends with full-reach manual clients and no flagged one, nor a space reached
 * by manual clients with no default to use.
 */
async function lockOrgClientTier(
  tx: Tx,
  orgId: string,
  integrationId: string,
  authKey: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`integration-org-clients:${orgId}:${integrationId}:${authKey}`})::bigint)`,
  );
}

/** The org default of the auth, if any. */
async function orgDefaultId(
  orgId: string,
  packageId: string,
  authKey: string,
  executor: DbOrTx,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: integrationOauthClients.id })
    .from(integrationOauthClients)
    .where(
      and(orgAuthClients(orgId, packageId, authKey), eq(integrationOauthClients.isDefault, true)),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * Encode a client row's (method, ciphertext) pair together, so a row never claims public with a
 * secret nor a secret-based method without one: `"none"` → no ciphertext; an undefined secret →
 * `null` (preserve); an empty secret otherwise → refused, as the CHECK cannot see it inside a
 * ciphertext and it would surface only at the provider.
 */
export function encodeClientAuthForStorage(input: {
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod?: string | undefined;
}): { tokenEndpointAuthMethod: string | null; clientSecretEncrypted: string } | null {
  if (input.clientSecret === undefined) {
    // Declaring a client public needs no secret; anything else without one is a preserve.
    if (input.tokenEndpointAuthMethod === "none") {
      return { tokenEndpointAuthMethod: "none", clientSecretEncrypted: "" };
    }
    return null;
  }
  const secret = input.clientSecret;
  if (input.tokenEndpointAuthMethod === "none") {
    // A secret beside "none" is refused by the route schemas, and auto-DCR declares "none" only
    // once the server registered a public client: nothing a caller asked to keep is dropped.
    return { tokenEndpointAuthMethod: "none", clientSecretEncrypted: "" };
  }
  if (secret.length === 0) {
    // Callers may bypass the route schema (auto-DCR): an empty secret is stored only beside an
    // explicit "none", never a method this function would have to invent.
    throw invalidRequest(
      input.tokenEndpointAuthMethod !== undefined
        ? `token_endpoint_auth_method='${input.tokenEndpointAuthMethod}' requires a client_secret, but an empty one was supplied. Send the secret, or declare token_endpoint_auth_method='none' to register a public client.`
        : `an empty client_secret was supplied with no token_endpoint_auth_method. Declare token_endpoint_auth_method='none' to register a public client, or send the secret with the method it belongs to.`,
    );
  }
  return {
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? null,
    clientSecretEncrypted: encryptCredentials({ client_secret: secret }),
  };
}

/** The access of a client created for the whole organization: every space. */
const WHOLE_ORGANIZATION: ClientAccess = {
  personalSpaces: "all",
  allTeamSpaces: true,
  spaceIds: [],
};
/** The access of a client created in a space with none named: that space alone. */
const HOME_ONLY: ClientAccess = { personalSpaces: "none", allTeamSpaces: false, spaceIds: [] };

/**
 * Where a new client lives: in a space (its home), with the access named or its home alone; for
 * the organization, in the default space with every space as its reach.
 */
async function newClientPlacement(
  scope: ClientListScope,
  access: ClientAccess | undefined,
  executor: DbOrTx,
): Promise<{ homeSpaceId: string; access: ClientAccess }> {
  if (!isSpaceScope(scope)) {
    return { homeSpaceId: await defaultSpaceOf(scope.orgId, executor), access: WHOLE_ORGANIZATION };
  }
  return { homeSpaceId: scope.spaceId, access: access ?? HOME_ONLY };
}

/**
 * Register a new custom OAuth2 client (an INSERT: N coexist). `scope` names its home (a space, or
 * the organization: its default space, reaching every space) and `opts.access` its reach (its home
 * alone by default). A public client is stored as `none` with no ciphertext; `opts.autoProvisioned`
 * marks a DCR machine client, one per auth and issuer (`idx_ioc_one_auto`), always for the
 * organization. Defaults: {@link insertClient}.
 */
export async function createIntegrationOAuthClient(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  input: {
    clientId: string;
    clientSecret: string;
    redirectUri?: string;
    /** Explicit `token_endpoint_auth_method` for this client; `"none"` = public. */
    tokenEndpointAuthMethod?: string;
  },
  opts: {
    autoProvisioned?: boolean;
    issuer?: string | null;
    access?: ClientAccess;
    governor?: ClientGovernor;
  } = {},
): Promise<IntegrationOAuthClientWithSecret> {
  if (isSpaceScope(scope)) await assertSpaceInScope(scope);
  const autoProvisioned = opts.autoProvisioned ?? false;
  assertRedirectUriNotReserved(input.redirectUri, autoProvisioned);
  const issuer = opts.issuer ?? null;
  assertClientAuth(await loadManifestOrThrow(scope, packageId), authKey, autoProvisioned);

  const clientAuth = encodeClientAuthForStorage(input)!;
  const row = await insertClient(scope, packageId, authKey, opts.access, opts.governor, {
    clientId: input.clientId,
    clientSecretEncrypted: clientAuth.clientSecretEncrypted,
    tokenEndpointAuthMethod: clientAuth.tokenEndpointAuthMethod,
    redirectUri: input.redirectUri ?? null,
    autoProvisioned,
    issuer,
  });
  return projectClient(row);
}

/**
 * Insert a client row homed per {@link newClientPlacement}, its chosen spaces, and the defaults it
 * takes (read inside the transaction, under the auth's lock): a manual client reaching every space
 * becomes the org default when there is none; created in a space, it becomes that space's choice
 * (404 where the integration is not placed there, rolling the insert back) unless it became the org
 * default, which the space then inherits; every other space it reaches that has no choice and no
 * org default to inherit chooses it. An auto-provisioned client is never a default: connect finds
 * it by its issuer.
 */
async function insertClient(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  requested: ClientAccess | undefined,
  governor: ClientGovernor | undefined,
  values: Omit<
    typeof integrationOauthClients.$inferInsert,
    | "orgId"
    | "homeSpaceId"
    | "personalSpaces"
    | "allTeamSpaces"
    | "integrationId"
    | "authKey"
    | "isDefault"
    | "createdAt"
    | "updatedAt"
  >,
): Promise<IntegrationOAuthClientRow> {
  const now = new Date();
  const answered =
    governor &&
    (await answeredGovernor(governor, [
      ...(isSpaceScope(scope) ? [scope.spaceId] : []),
      ...(requested?.spaceIds ?? []),
    ]));
  return db.transaction(async (tx) => {
    await lockOrgClientTier(tx, scope.orgId, packageId, authKey);
    const { homeSpaceId, access } = await newClientPlacement(scope, requested, tx);
    const all = await loadReachSpaces(scope.orgId, tx);
    assertAccessShape(access, homeSpaceId, all);
    if (answered) {
      await assertAccessChangeAllowed(answered, homeSpaceId, null, access);
    }
    const manual = !values.autoProvisioned;
    const makeOrgDefault =
      manual &&
      reachesEverySpace(access) &&
      (await orgDefaultId(scope.orgId, packageId, authKey, tx)) === null;
    const [row] = await tx
      .insert(integrationOauthClients)
      .values({
        ...values,
        orgId: scope.orgId,
        homeSpaceId,
        personalSpaces: access.personalSpaces,
        allTeamSpaces: access.allTeamSpaces,
        integrationId: packageId,
        authKey,
        isDefault: makeOrgDefault,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("insertClient: insert returned no row");
    await writeChosenSpaces(tx, row.id, scope.orgId, [], access.spaceIds);
    if (manual) {
      const reached = reachedSpaceIds({ ...access, homeSpaceId }, all);
      // The home first: a refusal there (not placed) rolls the insert back. A client that became
      // the org default is inherited there instead: a choice of its own would stop the home from
      // following the org default when it changes.
      if (isSpaceScope(scope) && !makeOrgDefault) {
        await chooseWhereNoDefault(tx, scope.orgId, packageId, authKey, [homeSpaceId], row.id, {
          strict: true,
          evenWithOrgDefault: true,
        });
      }
      await chooseWhereNoDefault(
        tx,
        scope.orgId,
        packageId,
        authKey,
        reached.filter((id) => id !== homeSpaceId),
        row.id,
      );
    }
    return row;
  });
}

/**
 * Write a choice naming `clientId` in each of `spaceIds` that has none, when the org has no default
 * the space would inherit (`evenWithOrgDefault`: whatever the org holds, for the home of a client
 * created in a space). A space where the integration is not placed takes none (404),
 * unless `strict`, which lets the refusal through.
 */
async function chooseWhereNoDefault(
  tx: Tx,
  orgId: string,
  packageId: string,
  authKey: string,
  spaceIds: readonly string[],
  clientId: string,
  opts: { strict?: boolean; evenWithOrgDefault?: boolean } = {},
): Promise<void> {
  if (spaceIds.length === 0) return;
  if (!opts.evenWithOrgDefault && (await orgDefaultId(orgId, packageId, authKey, tx)) !== null) {
    return;
  }
  for (const spaceId of spaceIds) {
    try {
      // `keepExisting`: a space that has a choice keeps it.
      await updateSpacePackage(
        { orgId, spaceId },
        packageId,
        { oauthClientDefault: { authKey, clientId, keepExisting: true } },
        { tx },
      );
    } catch (err) {
      if (opts.strict || !(err instanceof ApiError && err.status === 404)) throw err;
    }
  }
}

/** Replace the chosen spaces of `clientId`: `before` → `after`. */
async function writeChosenSpaces(
  tx: Tx,
  clientId: string,
  orgId: string,
  before: readonly string[],
  after: readonly string[],
): Promise<void> {
  const removed = before.filter((id) => !after.includes(id));
  const added = after.filter((id) => !before.includes(id));
  if (removed.length > 0) {
    await tx
      .delete(integrationOauthClientSpaces)
      .where(
        and(
          eq(integrationOauthClientSpaces.clientId, clientId),
          inArray(integrationOauthClientSpaces.spaceId, removed),
        ),
      );
  }
  if (added.length > 0) {
    await tx
      .insert(integrationOauthClientSpaces)
      .values(added.map((spaceId) => ({ clientId, spaceId, orgId })));
  }
}

/**
 * The chosen spaces are team spaces of the organization, never the home, and stand only beside a
 * team axis that does not already reach them all.
 */
function assertAccessShape(
  access: ClientAccess,
  homeSpaceId: string,
  all: readonly ReachSpace[],
): void {
  if (access.allTeamSpaces && access.spaceIds.length > 0) {
    throw invalidRequest(
      "space_ids must be empty when all_team_spaces is true: every team space is already reached",
      "space_ids",
    );
  }
  for (const spaceId of access.spaceIds) {
    const space = all.find((s) => s.id === spaceId);
    if (!space)
      throw invalidRequest(`Space '${spaceId}' is not a space of this organization`, "space_ids");
    if (space.kind !== "team") {
      throw invalidRequest(
        `Space '${spaceId}' is a personal space: a client enters personal spaces only through personal_spaces`,
        "space_ids",
      );
    }
    if (spaceId === homeSpaceId) {
      throw invalidRequest(
        `Space '${spaceId}' is the client's home: it is always reached`,
        "space_ids",
      );
    }
  }
}

/**
 * Who may move a client's access from `before` (`null`: a new client) to `after`. An axis of the
 * organization, on either side, needs `org-integrations:configure`. Otherwise the home's
 * `integrations:configure`, and each team space added needs it too (it may change how that space
 * connects); a change that only removes chosen spaces may also be made by those spaces' governors.
 */
async function assertAccessChangeAllowed(
  governor: ClientGovernor,
  homeSpaceId: string,
  before: ClientAccess | null,
  after: ClientAccess,
): Promise<void> {
  if (hasOrgAxis(after) || (before !== null && hasOrgAxis(before))) {
    if (!governor.configuresOrg) {
      throw forbidden(
        "Only an organization administrator (org-integrations:configure) can make an OAuth client reach every personal or team space, or narrow one that does",
      );
    }
    return;
  }
  const added = after.spaceIds.filter((id) => !(before?.spaceIds ?? []).includes(id));
  const removed = (before?.spaceIds ?? []).filter((id) => !after.spaceIds.includes(id));
  const governsHome = await governor.configuresSpace(homeSpaceId);
  if (!governsHome) {
    const removesOnlyOwnSpaces =
      before !== null &&
      added.length === 0 &&
      removed.length > 0 &&
      (await everyAsync(removed, (id) => governor.configuresSpace(id)));
    if (removesOnlyOwnSpaces) return;
    throw forbidden(
      "Only a governor of the client's home space (integrations:configure there) can change its access",
    );
  }
  for (const spaceId of added) {
    if (!(await governor.configuresSpace(spaceId))) {
      throw forbidden(
        `Adding space '${spaceId}' to an OAuth client requires integrations:configure in that space`,
      );
    }
  }
}

/**
 * `governor`'s answers for `spaceIds`, read before a transaction opens: a space other than the
 * request's is read from the caller's role there, through the root connection, and on tier 0
 * (PGlite, one connection) that read would wait forever behind the transaction holding it. A space
 * not read here counts as not configured.
 */
async function answeredGovernor(
  governor: ClientGovernor,
  spaceIds: readonly string[],
): Promise<ClientGovernor> {
  const held = new Set<string>();
  for (const spaceId of new Set(spaceIds)) {
    if (await governor.configuresSpace(spaceId)) held.add(spaceId);
  }
  return { configuresOrg: governor.configuresOrg, configuresSpace: (id) => held.has(id) };
}

async function everyAsync<T>(
  items: readonly T[],
  test: (item: T) => Promise<boolean> | boolean,
): Promise<boolean> {
  for (const item of items) if (!(await test(item))) return false;
  return true;
}

/** Refuse a write on `client` the caller does not hold ({@link clientActions}). */
async function assertClientAction(
  client: IntegrationOAuthClientWithSecret,
  governor: ClientGovernor | undefined,
  action: keyof ClientActions,
): Promise<void> {
  if (!governor) return;
  const actions = await clientActions(reachRow(client), governor);
  if (actions[action]) return;
  throw forbidden(
    hasOrgAxis(reachRow(client)) || client.autoProvisioned
      ? `OAuth client '${client.id}' serves the whole organization: only an organization administrator (org-integrations:configure) can ${action === "delete" ? "delete" : "change"} it`
      : `OAuth client '${client.id}' is governed by its home space: integrations:configure there is required`,
  );
}

/**
 * Adopt a client the deployment ships (`SYSTEM_INTEGRATIONS`): a row naming it and holding no
 * credential, homed and reaching as {@link createIntegrationOAuthClient}. A space adopts a given
 * client once (`idx_ioc_one_adoption`).
 */
export async function adoptSystemIntegrationClient(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  systemClientRef: string,
  opts: { access?: ClientAccess; governor?: ClientGovernor } = {},
): Promise<IntegrationOAuthClientWithSecret> {
  if (isSpaceScope(scope)) await assertSpaceInScope(scope);
  assertClientAuth(await loadManifestOrThrow(scope, packageId), authKey, false);
  if (!resolveSystemClientForAuth(systemClientRef, packageId, authKey)) {
    throw invalidRequest(
      `The platform provides no OAuth client '${systemClientRef}' for '${packageId}' auth '${authKey}'`,
      "system_client_ref",
    );
  }
  const row = await insertClient(scope, packageId, authKey, opts.access, opts.governor, {
    systemClientRef,
    clientId: null,
    clientSecretEncrypted: "",
  }).catch((err: unknown) => {
    if (!isUniqueViolation(err, ADOPTION_INDEX)) throw err;
    throw conflict(
      "system_client_already_adopted",
      `The platform's OAuth client '${systemClientRef}' is already registered in this space for '${packageId}' auth '${authKey}'`,
    );
  });
  return projectClient(row);
}

/** The unique index that holds one adoption of a system client per home space. */
const ADOPTION_INDEX = "idx_ioc_one_adoption";

/** The client `clientId` of `packageId` in `orgId`, or 404. */
async function loadClientRow(
  orgId: string,
  packageId: string,
  clientId: string,
  executor: DbOrTx = db,
  lock?: "update",
): Promise<IntegrationOAuthClientRow> {
  const query = executor
    .select()
    .from(integrationOauthClients)
    .where(clientByIdFilter(orgId, packageId, clientId))
    .limit(1);
  const [row] = lock ? await query.for(lock) : await query;
  if (!row) throw notFound(`OAuth client '${clientId}' not found`);
  return row;
}

/**
 * Update a custom client in place, by id wherever it is homed (404 outside the org); an absent
 * field is unchanged, an omitted secret preserves the stored pair unless a method is declared.
 * `governor`: the caller, refused (403) unless it governs the client ({@link clientActions}).
 */
export async function updateIntegrationOAuthClient(
  orgId: string,
  packageId: string,
  clientId: string,
  input: {
    /** Omit to PRESERVE the stored secret; `""` declares the client public. */
    clientSecret?: string;
    /** Omit to keep, `null` to clear. */
    redirectUri?: string | null;
    /** Explicit `token_endpoint_auth_method` for this client; `"none"` = public. */
    tokenEndpointAuthMethod?: string;
  },
  governor?: ClientGovernor,
): Promise<{
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
}> {
  // Only a manual client reaches an edit (auto-provisioned ones are refused below).
  assertRedirectUriNotReserved(input.redirectUri, false);
  const existingRow = await loadClientRow(orgId, packageId, clientId);
  // Nothing of its own to edit: its credentials are the deployment's.
  if (existingRow.systemClientRef !== null) {
    throw invalidRequest(
      `OAuth client '${clientId}' uses the platform's client '${existingRow.systemClientRef}' and holds no setting of its own; delete it and register another to change it.`,
    );
  }
  // Machine-managed: a manual edit would point DCR's find-or-create at hand-entered credentials.
  if (existingRow.autoProvisioned) {
    throw invalidRequest(
      `OAuth client '${clientId}' is auto-provisioned (DCR) and cannot be edited manually; an org administrator deletes it to re-trigger registration.`,
    );
  }
  const previous = await projectClient(existingRow);
  await assertClientAction(previous, governor, "edit");
  // An omitted secret keeps the stored pair (a redirect-URI edit must not clear it); a new secret
  // alone keeps the stored secret-based method.
  const keptMethod =
    input.clientSecret && existingRow.tokenEndpointAuthMethod !== "none"
      ? (existingRow.tokenEndpointAuthMethod ?? undefined)
      : undefined;
  const clientAuth = encodeClientAuthForStorage({
    ...input,
    tokenEndpointAuthMethod: input.tokenEndpointAuthMethod ?? keptMethod,
  });

  // An absent secret beside a secret-based method is a change: with a stored secret it switches
  // its transport; with none it is refused rather than half-applied.
  let methodOnly: string | undefined;
  if (clientAuth === null && input.tokenEndpointAuthMethod !== undefined) {
    if (existingRow.clientSecretEncrypted === "") {
      throw invalidRequest(
        `OAuth client '${clientId}' is registered as a public client and stores no client_secret, ` +
          `so it cannot be changed to token_endpoint_auth_method='${input.tokenEndpointAuthMethod}' ` +
          `without one. Send the client_secret together with the method.`,
        "client_secret",
      );
    }
    methodOnly = input.tokenEndpointAuthMethod;
  }

  const [row] = await db
    .update(integrationOauthClients)
    .set({
      ...(clientAuth
        ? {
            clientSecretEncrypted: clientAuth.clientSecretEncrypted,
            tokenEndpointAuthMethod: clientAuth.tokenEndpointAuthMethod,
          }
        : methodOnly !== undefined
          ? { tokenEndpointAuthMethod: methodOnly }
          : {}),
      ...(input.redirectUri !== undefined ? { redirectUri: input.redirectUri } : {}),
      updatedAt: new Date(),
    })
    .where(clientByIdFilter(orgId, packageId, clientId))
    .returning();
  if (!row) throw notFound(`OAuth client '${clientId}' not found`);
  return { previous, client: await projectClient(row) };
}

/** An access change: the client before and after, and the spaces it stopped reaching. */
interface ClientAccessChange {
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
  /** The spaces the client reached before and no longer reaches. */
  leftSpaceIds: string[];
  /** Schedules disabled in those spaces, their connection no longer serving there. */
  disabledScheduleIds: string[];
}

/**
 * Replace a manual client's access (`PUT …/oauth-clients/{id}/access`): its two axes and its chosen
 * team spaces, the home always reached. Governed per {@link assertAccessChangeAllowed}. Reaching
 * every space with no org default makes it the default; the org default narrowed is refused
 * (409 `default_client_in_use`) while another client reaches every space, and otherwise drops the
 * flag. Every space it reaches with no choice and no org default to inherit chooses it. In each
 * space it leaves: the choices naming it are cleared (the space inherits, or takes its oldest
 * remaining client), the shares of the connections it minted are withdrawn (409 `connection_pinned`
 * while an admin pin or org default there names one) and the schedules naming them there disabled.
 */
export async function setIntegrationOAuthClientAccess(
  orgId: string,
  packageId: string,
  clientId: string,
  access: ClientAccess,
  governor: ClientGovernor,
): Promise<ClientAccessChange> {
  const [read] = await db
    .select({
      id: integrationOauthClients.id,
      authKey: integrationOauthClients.authKey,
      homeSpaceId: integrationOauthClients.homeSpaceId,
    })
    .from(integrationOauthClients)
    .where(clientByIdFilter(orgId, packageId, clientId))
    .limit(1);
  if (!read) throw notFound(`OAuth client '${clientId}' not found`);
  const after: ClientAccess = { ...access, spaceIds: [...new Set(access.spaceIds)].sort() };
  const answered = await answeredGovernor(governor, [
    read.homeSpaceId,
    ...((await loadChosenSpaces([read.id])).get(read.id) ?? []),
    ...after.spaceIds,
  ]);
  return db.transaction(async (tx) => {
    // The org row orders this with space creation, which reads the axes after it.
    await lockOrganizationRow(tx, orgId);
    await lockOrgClientTier(tx, orgId, packageId, read.authKey);
    const row = await loadClientRow(orgId, packageId, clientId, tx, "update");
    const previous = await projectClient(row, tx);
    if (row.autoProvisioned) {
      throw invalidRequest(
        `OAuth client '${clientId}' is auto-provisioned (DCR): it serves every space of the organization and its access does not change.`,
      );
    }
    const before: ClientAccess = {
      personalSpaces: row.personalSpaces,
      allTeamSpaces: row.allTeamSpaces,
      spaceIds: previous.space_ids,
    };
    const all = await loadReachSpaces(orgId, tx);
    assertAccessShape(after, row.homeSpaceId, all);
    await assertAccessChangeAllowed(answered, row.homeSpaceId, before, after);

    const reachedBefore = reachedSpaceIds({ ...before, homeSpaceId: row.homeSpaceId }, all);
    const reachedAfter = reachedSpaceIds({ ...after, homeSpaceId: row.homeSpaceId }, all);
    const left = reachedBefore.filter((id) => !reachedAfter.includes(id));
    const entered = reachedAfter.filter((id) => !reachedBefore.includes(id));

    let isDefault = row.isDefault;
    if (row.isDefault && !reachesEverySpace(after)) {
      if (await otherFullReachClient(tx, orgId, packageId, row.authKey, row.id)) {
        throw conflict(
          "default_client_in_use",
          `OAuth client '${clientId}' is the organization's default for '${packageId}' auth '${row.authKey}' and another client reaches every space: make that one the default first.`,
        );
      }
      isDefault = false;
    } else if (!row.isDefault && reachesEverySpace(after)) {
      isDefault = (await orgDefaultId(orgId, packageId, row.authKey, tx)) === null;
    }

    const disabledScheduleIds = await leaveSpaces(tx, orgId, row.id, left);
    const [updated] = await tx
      .update(integrationOauthClients)
      .set({
        personalSpaces: after.personalSpaces,
        allTeamSpaces: after.allTeamSpaces,
        isDefault,
        updatedAt: new Date(),
      })
      .where(eq(integrationOauthClients.id, row.id))
      .returning();
    await writeChosenSpaces(tx, row.id, orgId, before.spaceIds, after.spaceIds);
    await clearChoicesNaming(tx, orgId, packageId, row.authKey, row.id, left);
    if ((await orgDefaultId(orgId, packageId, row.authKey, tx)) === null) {
      // The org default just dropped, or there was none: every space reached by manual clients
      // keeps one to use, the entered spaces first naming this client.
      await chooseWhereNoDefault(tx, orgId, packageId, row.authKey, entered, row.id);
      await defaultSpacesToReachingClients(tx, orgId, packageId, row.authKey);
    }
    return {
      previous,
      client: await projectClient(updated!, tx),
      leftSpaceIds: left,
      disabledScheduleIds,
    };
  });
}

/** Another manual client of the auth reaching every space, `exceptId` aside. */
async function otherFullReachClient(
  tx: Tx,
  orgId: string,
  packageId: string,
  authKey: string,
  exceptId: string,
): Promise<boolean> {
  const [other] = await tx
    .select({ id: integrationOauthClients.id })
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(orgId, packageId, authKey),
        eq(integrationOauthClients.autoProvisioned, false),
        eq(integrationOauthClients.personalSpaces, "all"),
        eq(integrationOauthClients.allTeamSpaces, true),
        ne(integrationOauthClients.id, exceptId),
      ),
    )
    .limit(1);
  return other !== undefined;
}

/**
 * The connections `clientId` minted stop serving `spaceIds`: their shares there are withdrawn and
 * the schedules naming them there disabled, as a withdrawal of the share would. Refused while an
 * admin pin or org default of one of those spaces names one of them.
 */
async function leaveSpaces(
  tx: Tx,
  orgId: string,
  clientId: string,
  spaceIds: readonly string[],
): Promise<string[]> {
  if (spaceIds.length === 0) return [];
  const minted = await tx
    .select({
      id: integrationConnections.id,
      userId: integrationConnections.userId,
      endUserId: integrationConnections.endUserId,
    })
    .from(integrationConnections)
    .where(
      and(eq(integrationConnections.orgId, orgId), eq(integrationConnections.clientRef, clientId)),
    )
    .orderBy(asc(integrationConnections.id))
    .for("update");
  if (minted.length === 0) return [];
  const ids = minted.map((c) => c.id);
  for (const spaceId of spaceIds) {
    await assertConnectionsUnpinned(
      tx,
      ids,
      `This OAuth client cannot stop serving space '${spaceId}': a connection it minted is used there`,
      spaceId,
    );
  }
  await tx
    .delete(integrationConnectionShares)
    .where(
      and(
        inArray(integrationConnectionShares.connectionId, ids),
        inArray(integrationConnectionShares.spaceId, [...spaceIds]),
      ),
    );
  return disableForeignSchedules(
    tx,
    minted.flatMap((c) => {
      const owner = actorFromIds(c.userId, c.endUserId);
      return owner ? spaceIds.map((inSpaceId) => ({ id: c.id, owner, inSpaceId })) : [];
    }),
    "connection_unshared",
  );
}

/** Drop the space choices naming `clientId` (in `spaceIds`, or everywhere): those spaces inherit. */
async function clearChoicesNaming(
  tx: Tx,
  orgId: string,
  packageId: string,
  authKey: string,
  clientId: string,
  spaceIds?: readonly string[],
): Promise<void> {
  if (spaceIds && spaceIds.length === 0) return;
  await tx
    .update(spacePackages)
    .set({
      oauthClientDefaults: sql`${spacePackages.oauthClientDefaults} - ${authKey}::text`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(spacePackages.packageId, packageId),
        spaceIds
          ? inArray(spacePackages.spaceId, [...spaceIds])
          : inArray(
              spacePackages.spaceId,
              tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId)),
            ),
        sql`${spacePackages.oauthClientDefaults} ->> ${authKey}::text = ${clientId}::text`,
      ),
    );
}

/**
 * With no org default for the auth, give every space reached by usable manual clients and holding
 * no choice its oldest one, as a space's first client becomes its default. A space where the
 * integration is not placed takes none: it connects nothing. Under {@link lockOrgClientTier}.
 */
async function defaultSpacesToReachingClients(
  tx: Tx,
  orgId: string,
  integrationId: string,
  authKey: string,
): Promise<void> {
  const rows = await tx
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(orgId, integrationId, authKey),
        eq(integrationOauthClients.autoProvisioned, false),
      ),
    )
    .orderBy(asc(integrationOauthClients.createdAt), asc(integrationOauthClients.id));
  const usable = (await projectClients(rows, tx)).filter((c) => !c.systemClientUnavailable);
  if (usable.length === 0) return;
  for (const space of await loadReachSpaces(orgId, tx)) {
    const oldest = usable.find((c) => reachesSpace(reachRow(c), space));
    if (!oldest) continue;
    await chooseWhereNoDefault(tx, orgId, integrationId, authKey, [space.id], oldest.id, {
      evenWithOrgDefault: true,
    });
  }
}

/** A connect-time client; its `clientRef` is pinned on the connection. */
export interface ResolvedConnectClient {
  clientId: string;
  /** Pre-registered redirect URI override, or null to use the platform default. */
  redirectUri: string | null;
  /** A per-server callback's tag, in the OAuth state so the callback refuses another path (mix-up). */
  redirectTag?: string;
  clientRef: string;
}

/**
 * Refuse, before the user consents, a client whose secret cannot be decrypted: sent on, it would
 * fail at the token exchange, or under a "none" manifest go out as public — a silent downgrade.
 */
function assertConnectClientUsable(client: IntegrationOAuthClientWithSecret): void {
  if (client.systemClientUnavailable) {
    throw conflict(
      "system_client_unavailable",
      `OAuth client '${client.id}' for '${client.integration_package_id}' auth '${client.auth_key}' uses the platform's client '${client.system_client_ref}', which this deployment no longer provides. An administrator chooses another default client; the connections it minted reconnect through that one.`,
    );
  }
  if (client.secretKeyUnavailable) {
    throw encryptionKeyUnavailable(null, {
      packageId: client.integration_package_id,
      authKey: client.auth_key,
      clientId: client.id,
    });
  }
  const where = `'${client.integration_package_id}' auth '${client.auth_key}'`;
  if (client.has_client_secret && client.clientSecret === "") {
    throw forbidden(
      `OAuth client '${client.id}' for ${where} holds a client_secret that cannot be decrypted, ` +
        `so no token request it makes can succeed and sending it as a public client would ` +
        `silently downgrade a confidential one. Restore the CONNECTION_ENCRYPTION_KEY this ` +
        `client was registered with, or re-register the client with its secret.`,
    );
  }
}

/**
 * The per-server callbacks are each trusted for one server by what the flow's state holds. A row an
 * admin registers on one would carry its tag into a state requiring nothing — a hostile server's
 * code delivered on that row's flow (mix-up). Only an auto-provisioned row carries a plain tag.
 *
 * Refuse a row's per-server redirect URI unless it is this flow's server's: a plain tag on an
 * auto-provisioned row, for the issuer the flow resolved; a `cimd/` tag on no row. Anything else
 * would send another server's tag with this flow's token endpoint.
 */
function assertRedirectBoundToFlow(
  client: IntegrationOAuthClientWithSecret,
  callback: NonNullable<ReturnType<typeof taggedCallbackOf>>,
  flowIssuer: string | undefined,
): void {
  const bound =
    callback.kind === "registered" &&
    client.autoProvisioned &&
    flowIssuer !== undefined &&
    callback.tag === authorizationServerTag(flowIssuer);
  if (!bound) {
    throw new ApiError({
      status: 403,
      code: "oauth_client_redirect_mismatch",
      title: "OAuth Client Redirect Mismatch",
      detail: `OAuth client '${client.id}' for '${client.integration_package_id}' auth '${client.auth_key}' declares a redirect URI reserved for the platform's per-server callbacks (${client.redirect_uri}) that is not the one of this connection's authorization server; change or clear the client's redirect_uri, or delete the client.`,
    });
  }
}

/** A 400 at every writer for a non-provisioned client's `redirect_uri` among the per-server callbacks. */
function assertRedirectUriNotReserved(
  redirectUri: string | null | undefined,
  autoProvisioned: boolean,
): void {
  const callback = redirectUri ? taggedCallbackOf(redirectUri) : undefined;
  if (callback && (callback.kind === "metadata_document" || !autoProvisioned)) {
    throw new ApiError({
      status: 400,
      code: "redirect_uri_reserved",
      title: "Reserved Redirect URI",
      detail: `redirect_uri ${redirectUri} is one of the platform's per-server callbacks (/api/integrations/callback/<tag> or /api/integrations/callback/cimd/<tag>), which no registered OAuth client may use; register the shared callback (/api/integrations/callback) or another URI.`,
      errors: [
        {
          field: "redirect_uri",
          code: "redirect_uri_reserved",
          title: "Reserved Redirect URI",
          message:
            "The /api/integrations/callback/<tag> and /callback/cimd/<tag> paths are reserved for the platform's per-server callbacks.",
        },
      ],
    });
  }
}

/** Project a space or org client into the resolved shape. */
function customConnectClient(
  client: IntegrationOAuthClientWithSecret,
  flowIssuer: string | undefined,
): ResolvedConnectClient {
  // Before the authorize redirect, never after the user has consented.
  assertConnectClientUsable(client);
  const callback = client.redirect_uri ? taggedCallbackOf(client.redirect_uri) : undefined;
  if (callback) assertRedirectBoundToFlow(client, callback, flowIssuer);
  return {
    // Non-null: `assertConnectClientUsable` refused an adopted client the platform no longer provides.
    clientId: client.client_id!,
    redirectUri: client.redirect_uri ?? null,
    ...(callback ? { redirectTag: callback.tag } : {}),
    clientRef: client.id,
  };
}

/**
 * The OAuth connect config of an initiate call (`ensureIntegrationOAuthClient`); for a classic auth
 * the endpoints stay `undefined` and the caller reads the manifest's.
 */
export interface ResolvedOAuthConnect {
  /** The client the space chose as its default (its own or its org's); none for an auto-provisioned auth. */
  spaceChoice: IntegrationOAuthClientWithSecret | null;
  /** The org's default the space inherits — the org's one machine client for an auto-provisioned auth. */
  orgDefault: IntegrationOAuthClientWithSecret | null;
  /** Whether the space holds manual clients of its own; absent for an auto-provisioned auth. */
  spaceHasOwnClients?: boolean;
  /** The client the caller chose for this connect ({@link resolveClientChoice}); ahead of any default. */
  explicitChoice?: IntegrationOAuthClientWithSecret;
  /** This instance's metadata document, ahead of any DCR machine client, when the server accepts one. */
  metadataDocumentClient?: ResolvedConnectClient;
  /** The server the client was chosen for: the OAuth state holds the `iss` requirement it relied on. */
  authorizationServer?: AuthorizationServerBinding;
  /** Discovered/declared issuer (overrides the manifest when set). */
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  /** RFC 8707 resource indicator (discovered for MCP, else manifest `resource`). */
  resource?: string;
  /** A remote source's checked server metadata: the authorize request reads scopes and S256 from it. */
  serverMetadata?: { issuer?: string; scopesSupported?: string[] };
}

/**
 * Which OAuth client a connect flow uses: the caller's choice, else the space's default (its
 * choice, else the org default). For an auto-provisioned auth the machine client or metadata
 * document. The `clientRef` is pinned.
 */
export function resolveConnectClient(
  integrationId: string,
  authKey: string,
  manifest: IntegrationManifest,
  auth: AfpsManifestAuth,
  resolved: ResolvedOAuthConnect,
): ResolvedConnectClient {
  const autoProvisioned = usesAutoProvisionedClient(manifest, auth);
  // An explicit choice was checked against the target by `resolveClientChoice`.
  const picked = resolved.explicitChoice ?? resolved.spaceChoice ?? resolved.orgDefault;
  if (picked) {
    // The server a per-server redirect URI may name: this flow's, when its client is provisioned.
    const flowIssuer = autoProvisioned ? resolved.authorizationServer?.issuer : undefined;
    return customConnectClient(picked, flowIssuer);
  }
  if (resolved.metadataDocumentClient) return resolved.metadataDocumentClient;
  // Nothing picked, so no client reaches every space (it would be the org default): only clients
  // of narrower reach can reach this space.
  if (resolved.spaceHasOwnClients) throw oauthClientDefaultMissing(integrationId, authKey);

  // `ensureIntegrationOAuthClient` throws when it provisions no client for an auto-provisioned auth.
  throw oauthClientNotRegistered(integrationId, authKey);
}

/** The space holds clients of its own but no default: no choice, and no org default to inherit. */
function oauthClientDefaultMissing(integrationId: string, authKey: string): ApiError {
  return conflict(
    "oauth_client_default_missing",
    `OAuth clients are registered for '${integrationId}' auth '${authKey}' but none is the default here: an administrator chooses one in the integration's settings.`,
  );
}

/**
 * No client to connect with. A platform client is never used until adopted, so when the deployment
 * offers one the refusal names it as the remedy.
 */
function oauthClientNotRegistered(integrationId: string, authKey: string): ApiError {
  const offered = listSystemIntegrationClientsFor(integrationId, authKey).map((def) => def.id);
  const remedy =
    offered.length > 0
      ? `, its own or by adopting the platform client ${offered.map((id) => `'${id}'`).join(" or ")}`
      : "";
  return new ApiError({
    status: 409,
    code: "oauth_client_not_registered",
    title: "OAuth Client Not Registered",
    detail: `Administrator must register OAuth client credentials for '${integrationId}' auth '${authKey}' before connection${remedy}`,
    extensions: { system_client_refs: offered },
  });
}

/**
 * Resolve a pinned `client_ref` to the credentials that mint and refresh a connection's tokens:
 * this instance's metadata documents (public, bound to the server their URL names), then
 * `integration_oauth_clients` of the connection's organization, by integration and auth, wherever
 * it is homed: where the connection serves is bounded by the client's reach
 * (`services/connection-reach.ts`), not by this read. A row that adopted a system
 * client resolves to that client's credentials, read from the registry. The method comes back
 * coherent with the secret; the client's declaration wins over the manifest's.
 * `null`: no such client here, an adopted system client the deployment no longer provides, or an
 * unreadable ciphertext; a missing key id throws the 503.
 */
export async function resolveIntegrationClientById(
  clientRef: string,
  /** The connection's organization, never its caller's: another org's client must not resolve. */
  clientScope: { orgId: string },
  integrationId: string,
  authKey: string,
  manifestAuthMethod: string | undefined,
): Promise<ResolvedOAuthClient | null> {
  const resolved = (clientId: string, clientSecret: string, method: string | undefined) => {
    const tokenEndpointAuthMethod = toSupportedTokenEndpointAuthMethod(method);
    return {
      clientId,
      clientSecret,
      ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
    };
  };
  // 1) A metadata document of this instance: public by construction, whatever the manifest says.
  const documentIssuer = issuerOfClientMetadataDocumentRef(clientRef);
  if (documentIssuer !== null) {
    return { ...resolved(clientRef, "", "none"), issuer: documentIssuer };
  }

  // A row's id is a UUID: anything else names no row (and would fail the `uuid` cast).
  if (!isUuid(clientRef)) return null;

  // 2) A client of the connection's org, by id AND integration and auth.
  const [row] = await db
    .select({
      systemClientRef: integrationOauthClients.systemClientRef,
      clientId: integrationOauthClients.clientId,
      clientSecretEncrypted: integrationOauthClients.clientSecretEncrypted,
      tokenEndpointAuthMethod: integrationOauthClients.tokenEndpointAuthMethod,
      issuer: integrationOauthClients.issuer,
    })
    .from(integrationOauthClients)
    .where(
      and(
        eq(integrationOauthClients.id, clientRef),
        eq(integrationOauthClients.orgId, clientScope.orgId),
        eq(integrationOauthClients.integrationId, integrationId),
        eq(integrationOauthClients.authKey, authKey),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.systemClientRef !== null) {
    // Re-validated against this (integrationId, authKey): the registry may have been reshuffled.
    const sys = resolveSystemClientForAuth(row.systemClientRef, integrationId, authKey);
    if (!sys) return null;
    // The entry's declaration wins, the manifest's stands in; `SYSTEM_INTEGRATIONS` refuses to
    // boot on a client omitting its secret without declaring "none".
    const method = sys.tokenEndpointAuthMethod ?? manifestAuthMethod;
    return resolved(sys.clientId, method === "none" ? "" : (sys.clientSecret ?? ""), method);
  }
  // An own client always carries its id (`ioc_system_xor_own`).
  if (row.clientId === null) return null;
  const bound = (client: ResolvedOAuthClient | null): ResolvedOAuthClient | null =>
    client && row.issuer !== null ? { ...client, issuer: row.issuer } : client;

  // The row's declaration wins; the manifest stands in when it has none.
  const method = row.tokenEndpointAuthMethod ?? manifestAuthMethod;
  // A public client stores no ciphertext (`ioc_public_iff_no_secret` makes emptiness "none").
  if (method === "none") {
    return bound(resolved(row.clientId, "", "none"));
  }

  const stored = decryptStoredCredential(
    () => decryptCredentials<{ client_secret?: string }>(row.clientSecretEncrypted),
    { integrationId, authKey, clientRef },
  );
  if (!stored) return null;
  const clientSecret = stored.client_secret ?? "";
  // An empty secret is not normalised to "none" (which would send `client_secret=`): the refresh
  // refuses the pair through `assertClientAuthCoherent` before anything reaches the wire.
  return bound(resolved(row.clientId, clientSecret, method));
}

/**
 * Remember on the OAuth client row the refresh failure blamed on it (a refused client or request),
 * so an administrator sees it beyond the log; `null` clears it after a successful refresh. Only the
 * RFC 6749 §5.2 `error` code is kept: the provider's free text stays in the log, since space
 * members read the client list. A document or unknown ref names no row: skipped.
 */
export async function recordClientRefreshError(
  orgId: string,
  clientRef: string | null,
  oauthError: string | null,
): Promise<void> {
  if (clientRef === null || !isUuid(clientRef)) return;
  await db
    .update(integrationOauthClients)
    .set({
      lastRefreshError: oauthError,
      lastRefreshErrorAt: oauthError === null ? null : new Date(),
    })
    .where(
      and(
        eq(integrationOauthClients.id, clientRef),
        eq(integrationOauthClients.orgId, orgId),
        oauthError === null ? isNotNull(integrationOauthClients.lastRefreshError) : undefined,
      ),
    );
}

/** A client that can connect an integration auth, as the UI lists it; never its secret. */
interface IntegrationClientDescriptor {
  /** The client's id: the `client_ref` of PUT .../default-client and of the connections it mints. */
  client_ref: string;
  /** The space it lives in, whose governors govern it while it has no axis of the organization. */
  home_space_id: string;
  /** `"all"`: it reaches every personal space; `"none"`: none but its home. */
  personal_spaces: "none" | "all";
  /** It reaches every team space, present and future. */
  all_team_spaces: boolean;
  /** The team spaces it reaches one by one, beside its home. */
  space_ids: string[];
  /** What the caller may do with it: the actions its menu offers and the routes accept. */
  actions: ClientActions;
  /** The id of the platform's client this one adopts, or `null` for a client with its own credentials. */
  system_client_ref: string | null;
  /** False when the adopted platform client is no longer provided: the client can be deleted, not used. */
  available: boolean;
  /** The registered `client_id`; `null` for an adopted platform client. */
  client_id: string | null;
  /** An adopted platform client's opaque display fingerprint (`sys_…`); `null` otherwise or once unavailable. */
  client_id_fingerprint: string | null;
  /** The RFC 6749 `error` code of the last refresh failure blamed on this client, cleared by the next success. */
  last_refresh_error: string | null;
  last_refresh_error_at: string | null;
  /** True for a DCR machine client — read-only in the UI (no manual edit). */
  auto_provisioned: boolean;
  /** True when the client carries a non-empty secret (confidential client). */
  has_client_secret: boolean;
  /**
   * The declared method (`null`: the manifest's; `"none"`: public), which the UI reads — not
   * `!has_client_secret`, false too for a confidential client whose secret was not re-entered.
   */
  token_endpoint_auth_method: string | null;
  /** Pre-registered redirect URI override, or null. */
  redirect_uri: string | null;
  /** The connections of the organization it minted. */
  connection_count: number;
  /**
   * Organization lists only: the spaces the caller can see that chose this client as their own
   * default (not the ones inheriting it).
   */
  default_in_space_ids?: string[];
  /** When the client was registered, so lists can order clients by it. */
  createdAt: string;
}

/** An opaque, stable display fingerprint of a system client_id, which is a deployment secret. */
function fingerprintSystemClientId(clientId: string): string {
  const hex = new Bun.CryptoHasher("sha256").update(clientId).digest("hex");
  return `sys_${hex.slice(0, 16)}`;
}

/** What a client list answers: the clients and the one a connect uses by default. */
interface IntegrationClientList {
  clients: IntegrationClientDescriptor[];
  /** The effective default: a space's choice (`inherited: false`) or the org default it inherits. */
  default: { client_ref: string; inherited: boolean } | null;
  /** The org default, which a space inherits when it chooses none. */
  org_default_ref: string | null;
}

/**
 * The OAuth clients `scope` sees, secrets omitted, oldest-first: for a space, those reaching it;
 * for the organization, all of them. `default` is the effective default (a space's choice, else
 * the org default; for the organization its flagged row). An organization list names, per client,
 * the spaces among `spacesSeen` (the caller's) that chose it. Auto-provisioned clients are listed
 * for deletion, never as the default. `governor` computes each client's `actions`.
 */
export async function listIntegrationClients(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  governor: ClientGovernor,
  spacesSeen: ReadonlySet<string> = new Set(),
): Promise<IntegrationClientList> {
  await assertListScope(scope, packageId, authKey);
  const listed = await loadScopeClients(scope, packageId, authKey, "all");
  const manual = listed.filter((c) => !c.autoProvisioned);
  const choiceId = isSpaceScope(scope) ? await readSpaceChoice(scope, packageId, authKey) : null;
  const { spaceChoice, orgDefault } = defaultsOf(manual, choiceId);
  const effective = spaceChoice ?? orgDefault;
  const counts = await countMintedConnections(
    scope.orgId,
    listed.map((c) => c.id),
  );
  const chosenBy = isSpaceScope(scope)
    ? null
    : await spacesChoosing(scope, packageId, authKey, spacesSeen);
  const clients: IntegrationClientDescriptor[] = [];
  for (const c of listed) {
    clients.push(
      describeClient(
        c,
        await clientActions(reachRow(c), governor),
        counts.get(c.id) ?? 0,
        chosenBy ? (chosenBy.get(c.id) ?? []) : undefined,
      ),
    );
  }
  return {
    clients,
    default: effective
      ? { client_ref: effective.id, inherited: spaceChoice === null && isSpaceScope(scope) }
      : null,
    org_default_ref: orgDefault?.id ?? null,
  };
}

/** Per client id, the spaces among `spacesSeen` that explicitly chose it as their default for the auth. */
async function spacesChoosing(
  org: OrgScope,
  packageId: string,
  authKey: string,
  spacesSeen: ReadonlySet<string>,
): Promise<Map<string, string[]>> {
  if (spacesSeen.size === 0) return new Map();
  const rows = await db
    .select({
      clientId: sql<string>`${spacePackages.oauthClientDefaults} ->> ${authKey}::text`,
      spaceId: spacePackages.spaceId,
    })
    .from(spacePackages)
    .innerJoin(spaces, eq(spaces.id, spacePackages.spaceId))
    .where(
      and(
        eq(spaces.orgId, org.orgId),
        eq(spacePackages.packageId, packageId),
        inArray(spacePackages.spaceId, [...spacesSeen]),
        sql`${spacePackages.oauthClientDefaults} ? ${authKey}::text`,
      ),
    )
    .orderBy(asc(spacePackages.spaceId));
  const byClient = new Map<string, string[]>();
  for (const row of rows) {
    byClient.set(row.clientId, [...(byClient.get(row.clientId) ?? []), row.spaceId]);
  }
  return byClient;
}

/** Per client id, the connections of the organization it minted (`client_ref`). */
async function countMintedConnections(
  orgId: string,
  clientIds: string[],
): Promise<Map<string, number>> {
  if (clientIds.length === 0) return new Map();
  const rows = await db
    .select({
      clientRef: integrationConnections.clientRef,
      count: sql<number>`count(*)::int`,
    })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.orgId, orgId),
        inArray(integrationConnections.clientRef, clientIds),
      ),
    )
    .groupBy(integrationConnections.clientRef);
  return new Map(rows.flatMap((r) => (r.clientRef ? [[r.clientRef, r.count] as const] : [])));
}

function describeClient(
  client: IntegrationOAuthClientWithSecret,
  actions: ClientActions,
  connectionCount: number,
  defaultInSpaceIds?: string[],
): IntegrationClientDescriptor {
  return {
    client_ref: client.id,
    home_space_id: client.home_space_id,
    personal_spaces: client.personal_spaces,
    all_team_spaces: client.all_team_spaces,
    space_ids: client.space_ids,
    actions,
    system_client_ref: client.system_client_ref,
    available: !client.systemClientUnavailable,
    client_id: publicClientId(client),
    client_id_fingerprint: client.client_id_fingerprint,
    last_refresh_error: client.last_refresh_error,
    last_refresh_error_at: client.last_refresh_error_at,
    auto_provisioned: client.autoProvisioned,
    has_client_secret: client.has_client_secret,
    token_endpoint_auth_method: client.token_endpoint_auth_method,
    redirect_uri: client.redirect_uri,
    connection_count: connectionCount,
    ...(defaultInSpaceIds ? { default_in_space_ids: defaultInSpaceIds } : {}),
    createdAt: client.createdAt,
  };
}

function unusableClient(clientRef: string, integrationId: string, authKey: string): ApiError {
  return invalidRequest(
    `OAuth client '${clientRef}' cannot be used for '${integrationId}' auth '${authKey}' here`,
    "client_ref",
  );
}

/**
 * The manual client `clientRef` names, when it can serve `scope`: one reaching the space, or for
 * the organization one reaching every space. The one rule behind a default and a connect-time
 * choice; 400 for a client that is unknown or out of reach, 409 for an adopted platform client the
 * deployment no longer provides.
 */
async function requireUsableClient(
  scope: ClientListScope,
  integrationId: string,
  authKey: string,
  clientRef: string,
  executor: DbOrTx = db,
): Promise<IntegrationOAuthClientWithSecret> {
  const reaching = await loadScopeClients(scope, integrationId, authKey, "selectable", executor);
  const chosen = reaching.find(
    (c) => c.id === clientRef && (isSpaceScope(scope) || reachesEverySpace(reachRow(c))),
  );
  if (!chosen) throw unusableClient(clientRef, integrationId, authKey);
  if (chosen.systemClientUnavailable) {
    throw conflict(
      "system_client_unavailable",
      `OAuth client '${clientRef}' uses the platform's client '${chosen.system_client_ref}', which this deployment no longer provides: it cannot be used.`,
    );
  }
  return chosen;
}

/**
 * The client a caller chose for one connect, validated as a default would be, every connect door
 * alike: an authorization-flow oauth2 auth whose clients an administrator registers (400), and a
 * manual client reaching the space (400/409).
 */
export async function resolveClientChoice(
  scope: SpaceScope,
  integrationId: string,
  authKey: string,
  manifest: IntegrationManifest,
  auth: AfpsManifestAuth,
  clientRef: string,
): Promise<IntegrationOAuthClientWithSecret> {
  if (auth.type !== "oauth2" || acquiresByConnectLogin(auth)) {
    throw invalidRequest(
      `Auth '${authKey}' of '${integrationId}' is not an authorization-flow oauth2 auth: there is no OAuth client to choose`,
      "client_ref",
    );
  }
  if (usesAutoProvisionedClient(manifest, auth) || hasPerConnectionAuthServer(manifest, auth)) {
    throw invalidRequest(
      `Auth '${authKey}' of '${integrationId}' uses an automatically registered OAuth client: there is no client to choose`,
      "client_ref",
    );
  }
  return requireUsableClient(scope, integrationId, authKey, clientRef);
}

/**
 * Whether the space would be left reached by usable manual clients and with no default: it
 * inherits only a default its org has. Read under {@link lockOrgClientTier}.
 */
async function leavesSpaceWithoutDefault(
  tx: Tx,
  scope: SpaceScope,
  integrationId: string,
  authKey: string,
): Promise<boolean> {
  const reaching = await loadScopeClients(scope, integrationId, authKey, "selectable", tx);
  return (
    reaching.some((c) => !c.systemClientUnavailable) &&
    (await orgDefaultId(scope.orgId, integrationId, authKey, tx)) === null
  );
}

/**
 * Set a space's default: any client reaching it. `clientRef: null` drops the choice, so the space
 * inherits the org default; refused (409 `oauth_client_default_missing`) while clients reach the
 * space and the org has no default. Written on the integration's placement row through
 * {@link updateSpacePackage}: 404 where it is not placed here. The client row is locked while the
 * choice is written, so a concurrent delete cannot leave a choice naming it.
 */
export async function setSpaceDefaultIntegrationClient(
  scope: SpaceScope,
  integrationId: string,
  authKey: string,
  clientRef: string | null,
): Promise<void> {
  await assertListScope(scope, integrationId, authKey);
  await db.transaction(async (tx) => {
    await lockOrgClientTier(tx, scope.orgId, integrationId, authKey);
    if (clientRef === null) {
      if (await leavesSpaceWithoutDefault(tx, scope, integrationId, authKey)) {
        throw conflict(
          "oauth_client_default_missing",
          `The organization has no default OAuth client for '${integrationId}' auth '${authKey}' to inherit: choose one of the clients reaching this space as its default.`,
        );
      }
    } else {
      const chosen = await requireUsableClient(scope, integrationId, authKey, clientRef, tx);
      const [locked] = await tx
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, chosen.id))
        .for("share");
      if (!locked) throw unusableClient(clientRef, integrationId, authKey);
    }
    await updateSpacePackage(
      scope,
      integrationId,
      { oauthClientDefault: { authKey, clientId: clientRef } },
      { tx },
    );
  });
}

/** Flag a client reaching every space as the org default; the flag moves, it is never cleared. */
export async function setOrgDefaultIntegrationClient(
  org: OrgScope,
  integrationId: string,
  authKey: string,
  clientRef: string,
): Promise<void> {
  await assertListScope(org, integrationId, authKey);
  await db.transaction(async (tx) => {
    await lockOrgClientTier(tx, org.orgId, integrationId, authKey);
    const chosen = await requireUsableClient(org, integrationId, authKey, clientRef, tx);
    const now = new Date();
    // Clear the flag first so the partial unique never sees two.
    await tx
      .update(integrationOauthClients)
      .set({ isDefault: false, updatedAt: now })
      .where(
        and(
          orgAuthClients(org.orgId, integrationId, authKey),
          eq(integrationOauthClients.isDefault, true),
        ),
      );
    const flagged = await tx
      .update(integrationOauthClients)
      .set({ isDefault: true, updatedAt: now })
      .where(eq(integrationOauthClients.id, chosen.id))
      .returning({ id: integrationOauthClients.id });
    if (flagged.length === 0) throw unusableClient(clientRef, integrationId, authKey);
  });
}

/**
 * Delete one client, by id wherever it is homed, with the connections it minted. The org default
 * is kept while another manual client reaches every space (`default_client_in_use`). The space
 * choices naming it go with it: those spaces inherit the org default or, with none, take their
 * oldest remaining client. `governor`: refused (403) unless it may delete ({@link clientActions}).
 */
export async function deleteIntegrationOAuthClient(
  orgId: string,
  packageId: string,
  clientId: string,
  governor?: ClientGovernor,
): Promise<{
  client: IntegrationOAuthClient;
  deletedConnections: number;
  disabledScheduleIds: string[];
}> {
  const existing = await projectClient(await loadClientRow(orgId, packageId, clientId));
  await assertClientAction(existing, governor, "delete");
  return deleteClientInTx(orgId, packageId, clientId);
}

/** {@link deleteIntegrationOAuthClient} past its governance check: space deletion reuses it. */
export async function deleteClientInTx(
  orgId: string,
  packageId: string,
  clientId: string,
  outer?: Tx,
): Promise<{
  client: IntegrationOAuthClient;
  deletedConnections: number;
  disabledScheduleIds: string[];
}> {
  const minted = and(
    eq(integrationConnections.orgId, orgId),
    eq(integrationConnections.clientRef, clientId),
  );
  const run = async (tx: Tx) => {
    const mintedBefore = await tx
      .select({ id: integrationConnections.id, userId: integrationConnections.userId })
      .from(integrationConnections)
      .where(minted);
    // Unlocked read for the auth key alone: the tier lock comes before the row lock below.
    const [tier] = await tx
      .select({ authKey: integrationOauthClients.authKey })
      .from(integrationOauthClients)
      .where(clientByIdFilter(orgId, packageId, clientId))
      .limit(1);
    if (tier) await lockOrgClientTier(tx, orgId, packageId, tier.authKey);
    const schedulesByPin = await schedulesByPinNaming(
      tx,
      mintedBefore.map((c) => c.id),
      mintedBefore.flatMap((c) => (c.userId ? [c.userId] : [])),
    );
    // The client, then its rows — the order a connect takes.
    const [client] = await tx
      .select({
        id: integrationOauthClients.id,
        authKey: integrationOauthClients.authKey,
        isDefault: integrationOauthClients.isDefault,
      })
      .from(integrationOauthClients)
      .where(clientByIdFilter(orgId, packageId, clientId))
      .for("update");
    if (!client) throw notFound(`OAuth client '${clientId}' not found`);
    if (
      client.isDefault &&
      (await otherFullReachClient(tx, orgId, packageId, client.authKey, client.id))
    ) {
      throw conflict(
        "default_client_in_use",
        `OAuth client '${clientId}' is the organization's default for '${packageId}' auth '${client.authKey}' and another client reaches every space: make that one the default first.`,
      );
    }
    // Locked as read, in id order: the rows checked below are exactly the rows deleted.
    const lockedMinted = await tx
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(minted)
      .orderBy(asc(integrationConnections.id))
      .for("update");
    await assertConnectionsUnpinned(
      tx,
      lockedMinted.map((c) => c.id),
      "A connection this OAuth client minted cannot be deleted",
    );
    const [deleted] = await tx
      .delete(integrationOauthClients)
      .where(eq(integrationOauthClients.id, client.id))
      .returning();
    await clearChoicesNaming(tx, orgId, packageId, client.authKey, client.id);
    if ((await orgDefaultId(orgId, packageId, client.authKey, tx)) === null) {
      await defaultSpacesToReachingClients(tx, orgId, packageId, client.authKey);
    }
    // Cascade: a connection whose minting client is gone can never refresh, so it is deleted in
    // the same transaction (as an IdP revokes an app's tokens). `client_ref` holds the client's
    // UUID, which no system id collides with; the DELETE trigger notifies the UI.
    const deletedConns =
      lockedMinted.length === 0
        ? []
        : await tx
            .delete(integrationConnections)
            .where(
              inArray(
                integrationConnections.id,
                lockedMinted.map((c) => c.id),
              ),
            )
            .returning(deletedConnectionOwner);
    // Every forget below locks its pins then schedules: locked here first for all of them, in the
    // plan's order, so two batches cannot each hold a row the other waits on.
    const forgotten = deletedConns.map((c) => c.id);
    const owners = [...new Set(deletedConns.flatMap((c) => (c.userId ? [c.userId] : [])))];
    if (owners.length > 0) {
      await tx
        .select({ id: integrationPins.id })
        .from(integrationPins)
        .where(
          and(
            inArray(integrationPins.userId, owners),
            arrayOverlaps(integrationPins.connectionIds, forgotten),
          ),
        )
        .orderBy(
          asc(integrationPins.packageId),
          asc(integrationPins.integrationId),
          asc(integrationPins.id),
        )
        .for("update");
    }
    if (forgotten.length > 0) {
      await tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(or(schedulesNamingAny(forgotten), schedulesIn(schedulesByPin)))
        .orderBy(asc(schedules.id))
        .for("update");
    }
    const disabledScheduleIds: string[] = [];
    for (const row of deletedConns) {
      disabledScheduleIds.push(...(await forgetDeletedConnection(tx, row, schedulesByPin)));
    }
    return {
      client: toPublicClient(await projectClient(deleted!, tx)),
      deletedConnections: deletedConns.length,
      disabledScheduleIds,
    };
  };
  return outer ? run(outer) : db.transaction(run);
}

/**
 * Before space `spaceId` is deleted: a client homed there that reaches beyond it moves its home to
 * the org's default space (the chosen spaces keep it where it served, the default space dropped
 * from them as now its home); one that reaches nothing else is deleted with its connections. Runs
 * in the deletion's transaction, under the org row lock it holds.
 */
export async function rehomeOrDeleteClientsOf(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<{ deletedClientIds: string[]; rehomedClientIds: string[] }> {
  const homed = await tx
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        eq(integrationOauthClients.orgId, orgId),
        eq(integrationOauthClients.homeSpaceId, spaceId),
      ),
    )
    .orderBy(asc(integrationOauthClients.id));
  if (homed.length === 0) return { deletedClientIds: [], rehomedClientIds: [] };
  const chosen = await loadChosenSpaces(
    homed.map((row) => row.id),
    tx,
  );
  const defaultSpaceId = await defaultSpaceOf(orgId, tx);
  const deletedClientIds: string[] = [];
  const rehomedClientIds: string[] = [];
  for (const row of homed) {
    const spaceIds = chosen.get(row.id) ?? [];
    if (hasOrgAxis(row) || spaceIds.length > 0) {
      await tx
        .update(integrationOauthClients)
        .set({ homeSpaceId: defaultSpaceId, updatedAt: new Date() })
        .where(eq(integrationOauthClients.id, row.id));
      // The default space is the home now: never one of the chosen spaces as well.
      await writeChosenSpaces(
        tx,
        row.id,
        orgId,
        spaceIds,
        spaceIds.filter((id) => id !== defaultSpaceId),
      );
      rehomedClientIds.push(row.id);
    } else {
      await deleteClientInTx(orgId, row.integrationId, row.id, tx);
      deletedClientIds.push(row.id);
    }
  }
  return { deletedClientIds, rehomedClientIds };
}

// ─────────────────────────────────────────────
// Identity extraction
// ─────────────────────────────────────────────

/**
 * Apply the AFPS `identity_claims` JSONPaths to a source (an unsupported path is `invalid_config`).
 * `accountId`: the `account_id` claim, else `email`/`account_email`/`sub`, else `"default"`.
 */
export function extractIdentity(
  manifest: IntegrationManifest,
  authKey: string,
  source: Record<string, unknown>,
): { accountId: string; identityClaims: Record<string, unknown> } {
  const auth = lookupAuth(manifest, authKey) as AfpsManifestAuth;
  const mapping = auth.identity_claims ?? {};
  const claims: Record<string, unknown> = {};
  for (const [outKey, path] of Object.entries(mapping)) {
    const value = evaluateIdentityPath(source, path, authKey, outKey);
    if (value !== undefined) claims[outKey] = value;
  }
  const accountId =
    (typeof claims.account_id === "string" && claims.account_id) ||
    (typeof source.email === "string" && source.email) ||
    (typeof source.account_email === "string" && source.account_email) ||
    (typeof source.sub === "string" && source.sub) ||
    PLACEHOLDER_ACCOUNT_ID;
  return { accountId, identityClaims: claims };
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

/** A write naming a space locks it before its client, label keys and rows: a space deletion's order. */
async function lockSpacesForKeyShare(tx: Tx, spaceIds: string[]): Promise<void> {
  if (spaceIds.length === 0) return;
  await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(inArray(spaces.id, spaceIds))
    .orderBy(asc(spaces.id))
    .for("key share");
}

/**
 * Lock `clientRef`'s row FOR SHARE (its access cannot change before the connection it stamps
 * commits) and refuse (409 `client_reach_too_narrow`) one that does not reach every space of
 * `spaceIds`. A ref naming none of the org's own clients (a metadata document, a system id) is
 * bounded by nothing.
 */
export async function lockMintingClient(
  tx: Tx,
  orgId: string,
  clientRef: string | null | undefined,
  spaceIds: readonly string[],
): Promise<void> {
  if (!clientRef || !isUuid(clientRef)) return;
  const [client] = await tx
    .select()
    .from(integrationOauthClients)
    .where(clientInOrg(orgId, clientRef))
    .for("share");
  if (!client) throw notFound(`OAuth client '${clientRef}' not found`);
  if (spaceIds.length === 0) return;
  const chosen = (await loadChosenSpaces([client.id], tx)).get(client.id) ?? [];
  const reach = { ...client, spaceIds: chosen };
  const all = await loadReachSpaces(orgId, tx);
  const outside = spaceIds.filter((spaceId) => {
    const space = all.find((s) => s.id === spaceId);
    return space !== undefined && !reachesSpace(reach, space);
  });
  if (outside.length > 0) throw clientReachTooNarrow(clientRef, outside);
}

/**
 * Refuse (409 `client_reach_too_narrow`) a reconnect of `connectionId` through `clientRef` when the
 * client does not serve the space it runs from and every space the connection is used in. Asked
 * before consent; the write asks again under its locks.
 */
export async function assertReconnectClientReach(
  scope: SpaceScope,
  connectionId: string,
  clientRef: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: integrationConnections.id,
        orgId: integrationConnections.orgId,
        spaceId: integrationConnections.spaceId,
        allTeamSpaces: integrationConnections.allTeamSpaces,
      })
      .from(integrationConnections)
      .where(
        and(
          eq(integrationConnections.id, connectionId),
          eq(integrationConnections.orgId, scope.orgId),
        ),
      )
      .limit(1);
    if (!row) return;
    await lockMintingClient(tx, scope.orgId, clientRef, [
      scope.spaceId,
      ...(await spacesConnectionIsUsedIn(tx, row)),
    ]);
  });
}

/**
 * The spaces a connection is used in beyond its owner: its own space when scoped to one, the team
 * spaces it is shared into, and, when it is shared with all of them, every team space its minting
 * client reaches (`all_team_spaces` is computed, so a space the client dropped is not one).
 */
async function spacesConnectionIsUsedIn(
  tx: Tx,
  row: { id: string; orgId: string; spaceId: string | null; allTeamSpaces: boolean },
): Promise<string[]> {
  const shared = await tx
    .select({ spaceId: integrationConnectionShares.spaceId })
    .from(integrationConnectionShares)
    .where(eq(integrationConnectionShares.connectionId, row.id));
  const team = row.allTeamSpaces ? await allTeamSpaceIds(tx, row) : [];
  return [
    ...new Set([...(row.spaceId ? [row.spaceId] : []), ...shared.map((s) => s.spaceId), ...team]),
  ];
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
    const namedLabel = [displayAccountId(input.accountId), input.labelHint]
      .map((raw) => (raw ? toMintedLabel(raw) : ""))
      .find((label) => label.length > 0);
    const row = await db.transaction(async (tx) => {
      await lockSpacesForKeyShare(tx, [target.scope.spaceId]);
      // The client was chosen for this space: re-asked under its lock, so a concurrent narrowing
      // cannot leave a connection minted outside its reach.
      await lockMintingClient(tx, target.scope.orgId, input.clientRef, [target.scope.spaceId]);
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
      if (restamped) await lockMintingClient(tx, target.scope.orgId, input.clientRef, []);
      const [existing] = await tx
        .select({
          id: integrationConnections.id,
          orgId: integrationConnections.orgId,
          accountId: integrationConnections.accountId,
          variables: integrationConnections.variables,
          spaceId: integrationConnections.spaceId,
          allTeamSpaces: integrationConnections.allTeamSpaces,
        })
        .from(integrationConnections)
        .where(ownerScope)
        .limit(1)
        .for("update");
      if (!existing) return undefined;
      assertDelegatedReconnect(target.delegated, existing.spaceId, target.scope.spaceId);
      if (restamped) {
        // The new client must serve every space the connection is used in, its own included.
        await lockMintingClient(tx, target.scope.orgId, input.clientRef, [
          target.scope.spaceId,
          ...(await spacesConnectionIsUsedIn(tx, existing)),
        ]);
      }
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
 * The actions `caller` holds on a listed row from `scope`'s space: {@link connectionActions}, with
 * `reconnect` only where `methodAvailable` (by default, the methods of `scope`'s space) renews it.
 */
export async function listedConnectionActions(
  scope: SpaceScope,
  packageId: string,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
  methodAvailable?: ReturnType<typeof reconnectMethods>,
) {
  let renews = methodAvailable;
  if (!renews) {
    const [read, registrations] = await Promise.all([
      readIntegrationManifestForConnect(scope, packageId),
      readOAuthClientRegistrations(scope.orgId, [packageId], [scope.spaceId]),
    ]);
    renews = reconnectMethods(new Map(read.ok ? [[packageId, read.manifest]] : []), registrations);
  }
  return (row: SelectableRow, rowShares: readonly string[]) =>
    connectionActions(row, caller, rowShares.includes(scope.spaceId), orgRole).filter(
      (action) => action !== "reconnect" || renews(packageId, row.authKey, scope.spaceId),
    );
}

/**
 * The resolver's `usable` set, each row projected for `caller` with the actions it holds and, for
 * its owner, the spaces it may share it into (`orgRole` `null`: none). `locked_by`: what a 409 would
 * refuse — an own row's delete, another's withdrawal from this space.
 */
export async function listIntegrationConnections(
  scope: SpaceScope,
  packageId: string,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
  methodAvailable?: ReturnType<typeof reconnectMethods>,
): Promise<IntegrationConnectionSummary[]> {
  await assertSpaceInScope(scope);
  const actor = caller.principal.actor;
  const rows = await listReachableConnections({ spaceId: scope.spaceId, actor }, "usable", [
    packageId,
  ]);
  if (rows.length === 0) return [];
  const actionsOf = await listedConnectionActions(
    scope,
    packageId,
    caller,
    orgRole,
    methodAvailable,
  );
  const ownerName = await resolveConnectionOwnerNames(rows);
  const own = rows.filter((row) => actorOwns(actor, row)).map((row) => row.id);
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
  return rows.map((row) => {
    const rowShares = shares.get(row.id) ?? [];
    const view = connectionViewOf(caller.principal, row, scope.spaceId, rowShares);
    return {
      ...serializeIntegrationConnection(row, view),
      owner_name: ownerName(row),
      locked_by: locks.get(row.id) ?? null,
      allowed_actions: actionsOf(row, rowShares),
      ...(view.owner && row.userId !== null
        ? { shareable_spaces: shareable.get(row.id) ?? [] }
        : {}),
    };
  });
}

/** One integration the actor could attach to an agent (own and/or shared into the space). */
interface UsableIntegration {
  integration_package_id: string;
  name: string;
  source: "own" | "shared" | "both";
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
  actor: Actor,
): Promise<UsableIntegration[]> {
  await assertSpaceInScope(scope);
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
    .where(usableInSpace(scope.spaceId, actor))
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
    return {
      integration_package_id: integrationId,
      name: nameMap.get(integrationId) ?? integrationId,
      source,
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

type ConnectionLock = NonNullable<IntegrationConnectionSummary["locked_by"]>;

/**
 * Which of `ids` an admin pin or an org default names (the pin wins): each binds whole, so neither
 * may lose a member. A member pin never locks — its owner's next run reports the loss.
 */
export async function connectionLocks(
  executor: DbOrTx,
  ids: readonly string[],
  spaceId?: string,
): Promise<Map<string, ConnectionLock>> {
  const locks = new Map<string, ConnectionLock>();
  if (ids.length === 0) return locks;
  const pins = await executor
    .select({ connectionIds: integrationPins.connectionIds })
    .from(integrationPins)
    .where(
      and(
        isNull(integrationPins.userId),
        spaceId === undefined ? undefined : eq(integrationPins.spaceId, spaceId),
        arrayOverlaps(integrationPins.connectionIds, [...ids]),
      ),
    );
  const orgDefaults = await executor
    .select({ connectionIds: integrationOrgDefaults.connectionIds })
    .from(integrationOrgDefaults)
    .where(
      and(
        spaceId === undefined ? undefined : eq(integrationOrgDefaults.spaceId, spaceId),
        arrayOverlaps(integrationOrgDefaults.connectionIds, [...ids]),
      ),
    );
  const wanted = new Set(ids);
  // Pins last, so they overwrite a default naming the same id.
  for (const row of orgDefaults) {
    for (const id of row.connectionIds) if (wanted.has(id)) locks.set(id, "org_default");
  }
  for (const row of pins) {
    for (const id of row.connectionIds) if (wanted.has(id)) locks.set(id, "admin_pin");
  }
  return locks;
}

/** 409 `connection_pinned` while {@link connectionLocks} locks one of `ids`. */
export async function assertConnectionsUnpinned(
  tx: Tx,
  ids: readonly string[],
  refused: string,
  spaceId?: string,
): Promise<void> {
  const locks = new Set((await connectionLocks(tx, ids, spaceId)).values());
  if (locks.has("admin_pin")) {
    throw conflict(
      "connection_pinned",
      `${refused} while an admin has pinned it to one or more agents. Remove it from the pin(s) first.`,
    );
  }
  if (locks.has("org_default")) {
    throw conflict(
      "connection_pinned",
      `${refused} while an org default names it. Remove it from the default first.`,
    );
  }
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

const deletedConnectionOwner = {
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
async function schedulesByPinNaming(
  tx: Tx,
  connectionIds: string[],
  ownerIds: string[],
): Promise<Map<string, PinNaming>> {
  const schedulesByPin = new Map<string, PinNaming>();
  if (connectionIds.length === 0 || ownerIds.length === 0) return schedulesByPin;
  const pins = await tx
    .select({ ...pinForgetColumns, userId: integrationPins.userId })
    .from(integrationPins)
    .where(
      and(
        inArray(integrationPins.userId, ownerIds),
        arrayOverlaps(integrationPins.connectionIds, connectionIds),
      ),
    );
  for (const pin of pins) {
    const { spaceId, integrationId } = pin;
    schedulesByPin.set(pin.id, { spaceId, integrationId, scheduleIds: [] });
  }
  await lockPinsGovernance(tx, schedulesByPin);
  for (const pin of pins) {
    const rows = await tx
      .select({ id: schedules.id })
      .from(schedules)
      .where(
        and(
          eq(schedules.spaceId, pin.spaceId),
          eq(schedules.packageId, pin.agentPackageId),
          eq(schedules.userId, pin.userId!),
        ),
      );
    schedulesByPin.get(pin.id)!.scheduleIds = rows.map((row) => row.id);
  }
  return schedulesByPin;
}

/** The schedules `schedulesByPin` holds, as a lock filter; `undefined` for none. */
function schedulesIn(schedulesByPin: ReadonlyMap<string, PinNaming>): SQL | undefined {
  const ids = [...schedulesByPin.values()].flatMap((pin) => pin.scheduleIds);
  return ids.length > 0 ? inArray(schedules.id, ids) : undefined;
}

/**
 * `lockIntegrationGovernance` for each (space, integration), sorted, before any row lock: an armed
 * schedule write takes it before its row, so taken after, it would deadlock.
 */
async function lockPinsGovernance(
  tx: Tx,
  schedulesByPin: ReadonlyMap<string, PinNaming>,
): Promise<void> {
  const pairs = new Map(
    [...schedulesByPin.values()].map((pin) => [`${pin.spaceId}:${pin.integrationId}`, pin]),
  );
  const sorted = [...pairs.values()].sort(
    (a, b) =>
      compareBinary(a.spaceId, b.spaceId) || compareBinary(a.integrationId, b.integrationId),
  );
  for (const pin of sorted) await lockIntegrationGovernance(tx, pin.spaceId, pin.integrationId);
}

/**
 * Drop a deleted connection from its owner's member pins and schedule overrides, and disable the
 * schedules {@link planConnectionForget} and an emptied pin leave unnamed. Returns those schedules:
 * the caller removes their jobs once committed (importing the scheduler would close a cycle).
 */
async function forgetDeletedConnection(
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
  const unnamed: string[] = [];
  for (const pin of plan.pins) {
    // An emptied set drops the pin: only an explicit write pins to none.
    if (pin.nextConnectionIds.length === 0) {
      const naming = schedulesByPin.get(pin.id);
      // A pin created since the read holds no lock yet: taken after the row locks, a deadlock with
      // a schedule write holding it is detected by Postgres and fails the delete, never a race.
      if (!naming) await lockIntegrationGovernance(tx, pin.spaceId, pin.integrationId);
      await tx.delete(integrationPins).where(eq(integrationPins.id, pin.id));
      const layer = pinLayer(pin, owner.id);
      const judged = await schedulesLayerMayName(layer, tx);
      unnamed.push(...(await disableSchedulesLeftUnnamed(tx, layer, judged, "connection_deleted")));
    } else {
      await tx
        .update(integrationPins)
        .set({ connectionIds: pin.nextConnectionIds, updatedAt: new Date() })
        .where(eq(integrationPins.id, pin.id));
    }
  }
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
        compareBinary(a.agentPackageId, b.agentPackageId) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        compareBinary(a.id, b.id),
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

/** Code-unit order: the same on every host, where `localeCompare` follows a locale. */
function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

/** Where a row reaches for one reader: `shared_here`; for its owner, its shares and origin. */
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
          ...(bound === null ? { all_team_spaces: row.allTeamSpaces } : {}),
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
 * unauthenticated integration, otherwise the caller's listed connections.
 */
export function toolSnapshotConnectionIds(
  manifest: IntegrationManifest,
  connections: readonly { id: string }[],
): (string | null)[] {
  return isUnauthenticatedIntegration(manifest) ? [null] : connections.map((c) => c.id);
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
  /** Only org admins may create personal connections here (`false` when not active). */
  block_user_connections: boolean;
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
  const allConnections = await listIntegrationConnections(
    scope,
    packageId,
    caller,
    orgRole,
    reconnectMethods(new Map([[packageId, manifest]]), oauthClients),
  );
  const [settings] = await db
    .select({ blocked: spacePackages.blockUserConnections })
    .from(spacePackages)
    .where(and(eq(spacePackages.packageId, packageId), eq(spacePackages.spaceId, scope.spaceId)));
  const { catalog: toolCatalog, snapshots } = await loadEffectiveToolCatalog({
    orgId: scope.orgId,
    spaceId: scope.spaceId,
    packageId,
    manifest,
    connectionIds: toolSnapshotConnectionIds(manifest, allConnections),
  });
  const auths: IntegrationAuthStatus[] = Object.entries(authsMap).map(([key, rawAuth]) => {
    // The run-policy `required` flag lives under `_meta["dev.appstrate/auth"]` (absent = false).
    const auth = rawAuth as AfpsManifestAuth;
    const resource = auth.resource ?? null;
    const keyConnections = allConnections.filter((c) => c.auth_key === key);
    return {
      auth_key: key,
      type: auth.type,
      required: appstrateAuthRequired(auth),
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
    block_user_connections: settings?.blocked === true,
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
    .leftJoin(spacePackages, placementRowJoin(packages.id, scope.spaceId))
    .where(
      and(
        eq(packages.id, packageId),
        orgOrSystemFilter(scope.orgId),
        notEphemeralFilter(),
        placementReadFilter(scope.spaceId),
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
