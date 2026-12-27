// SPDX-License-Identifier: Apache-2.0

/**
 * Credential-proxy integration resolver — backs the public
 * `/api/credential-proxy/proxy` endpoint on `integration_connections`.
 *
 * Resolves credentials from the same integration credential
 * machinery that backs the sidecar's `/internal/integration-credentials/*`
 * surface — `integration_connections` rows + the manifest's `delivery.http`
 * plan — and synthesises a {@link ProxyCredentialsPayload} that
 * {@link proxyCall} consumes verbatim (credential injection +
 * `{{var}}` substitution + `authorized_uris` allowlist).
 *
 * `X-Integration-Id` carries the integration package id (`@scope/name`); which
 * connection is decrypted is `selectAccessibleConnection`'s call: a member of the
 * `X-Run-Id` run's bound set, else one {@link listConnectionsOutsideRun} lists.
 *
 * The payload is built by `buildProxyCredentialsPayload` (`@appstrate/connect`),
 * the one definition of its shape and injection contract.
 */

import {
  resolveAfpsHttpDelivery,
  buildProxyCredentialsPayload,
  decryptCredentialsToStringMap,
  type AfpsHttpDelivery as ConnectAfpsHttpDelivery,
  type ProxyCredentialsPayload,
} from "@appstrate/connect";
import { apiCallGrant, getApiCallConfigs } from "@appstrate/core/integration";
import type { ApiAccess } from "@appstrate/core/api-access";
import { readRunApiAccess } from "../run-integration-access.ts";
import { credentialTemplateRefs } from "@appstrate/afps-shared/credential-template";
import {
  renderAuthAuthorizedUris,
  type AfpsManifestAuth,
} from "../integration-manifest-helpers.ts";
import { actorOwns, type Actor } from "../../lib/actor.ts";
import { connectionVariablesOf } from "../../lib/connection-identity.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { logger } from "../../lib/logger.ts";
import { decryptStoredCredential } from "../../lib/stored-credential.ts";
import { notFound, type ResolutionFieldError } from "../../lib/errors.ts";
import type { ConnectOfferPolicy } from "../../lib/connect-offer-policy.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { attachConnectOffers } from "../connect/preflight-connect-offer.ts";
import { requireAttributableRun } from "../state/runs.ts";
import { requireCallerRun } from "./access.ts";
import type { McpEndpoint } from "./mcp-endpoint.ts";
import {
  assertIntegrationActive,
  assertPlacedInOwnSpace,
  connectionParam,
  listReachableConnections,
  proxyConnectionVerdicts,
  selectAccessibleConnection,
  upstreamRejectionStreak,
  type ConnectionNaming,
  type ProxyConnectionStatus,
  type ProxyReach,
  type ResolvedConnectionRow,
  type RunBoundSelection,
} from "../integration-connections.ts";
import { renderRemoteSource } from "../integration-manifest-helpers.ts";
import { loadToolPolicy, toolBlockedInSpace } from "../integration-tool-catalog.ts";
import { listSpaceDefaultsForResolver } from "../space-integration-defaults-service.ts";
import { listActivePackages } from "../space-packages.ts";
import type { ConnectionVariables } from "../connect/connection-variables.ts";
import {
  readIntegrationManifestForProxy,
  readPublishedIntegrationManifests,
  type ResolvedIntegrationVersion,
} from "../integration-service.ts";
import { refreshConnectionCredential } from "../integration-token-refresh.ts";
import {
  isPartOfRun,
  isUnauthenticatedIntegration,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { CredentialStatus } from "../../lib/credential-status-header.ts";

/**
 * What the proxy's forced refresh leaves it with: a credential to replay the call with, the
 * {@link CredentialStatus} of a rejected credential it could not recover (the relayed 401's
 * `X-Appstrate-Credential-Status`), or `null` when nothing accessible serves.
 */
export type ForcedRefreshResult =
  | { kind: "replay"; payload: ProxyCredentialsPayload }
  | { kind: "verdict"; credential: CredentialStatus }
  | null;

/** An `X-Run-Id` run, which also names the integration version the call is authorized against. */
export interface ProxyRunSelection extends RunBoundSelection {
  /** The version the run froze at kickoff for this integration; `null` when it froze none. */
  frozenVersion: () => Promise<ResolvedIntegrationVersion | null>;
  /** The agent's limit on this integration's `api_call`; `undefined` = none. */
  apiAccess: () => Promise<ApiAccess | undefined>;
}

/**
 * The `X-Run-Id` run, bound to the ACTOR: a caller borrows only the snapshot of a run of its own
 * that it executes itself ({@link requireCallerRun}). Each read checks the run anew, so a run that
 * finished since the call started stops lending.
 */
export function runBoundSelection(input: {
  orgId: string;
  spaceId: string;
  runId: string;
  integrationId: string;
  actor: Actor;
}): ProxyRunSelection {
  const { orgId, spaceId, runId, integrationId, actor } = input;
  const callerRun = () => requireCallerRun({ orgId, runId, spaceId, actor });
  return {
    id: runId,
    boundSet: async () => (await callerRun()).resolvedConnections?.[integrationId] ?? [],
    frozenVersion: async () =>
      (await callerRun()).resolvedIntegrationVersions?.[integrationId] ?? null,
    apiAccess: async () =>
      readRunApiAccess(integrationId, { ...(await callerRun()), orgId }, runId),
  };
}

/**
 * A run the platform executes, read from its own row (org- and space-filtered) at each use: the
 * run reaches the snapshot it bound at kickoff, and only it, while it is in flight
 * (`requireAttributableRun`, the predicate every run door applies): a finished run lends nothing.
 * The caller has already checked the integration against the run's definition
 * (`run-integration-access.ts`). `apiAccess` is the spawn spec's, frozen at launch.
 */
export function platformRunSelection(input: {
  orgId: string;
  spaceId: string;
  runId: string;
  integrationId: string;
  apiAccess: ApiAccess | undefined;
}): ProxyRunSelection {
  const { orgId, spaceId, runId, integrationId, apiAccess } = input;
  const run = () => requireAttributableRun({ orgId, runId, spaceId });
  return {
    id: runId,
    boundSet: async () => (await run()).resolvedConnections?.[integrationId] ?? [],
    frozenVersion: async () => (await run()).resolvedIntegrationVersions?.[integrationId] ?? null,
    apiAccess: async () => apiAccess,
  };
}

/**
 * Which way a proxy call is authorized: for a run, against the version it froze; outside one,
 * against the latest published version, or the one `version` names.
 *
 * `version` is internal-only: no HTTP door sets it. The `/api/credential-proxy/proxy` route (and
 * the MCP `call_integration_tool`, which re-enters it) builds its input field by field and never names it.
 * Its callers are the server sync of a draft (`integration-server-sync.ts`), whose route
 * requires write authority on the package's home, the authority a run launched with the
 * integration's draft (`dependency_overrides`, `403 draft_not_writable`) requires, and the listing
 * a chat message leaves behind (`late-listing.ts`), on the version its run froze.
 *
 * `beforeActivation` is internal-only too, and no tool call sets it: the listing a person's
 * assistant makes before proposing an integration that is off ({@link assertPlacedInOwnSpace}).
 */
export type ProxyCallPath =
  | { run: ProxyRunSelection; reach?: never; version?: never; beforeActivation?: never }
  | {
      reach: ProxyReach;
      run?: never;
      version?: ResolvedIntegrationVersion;
      beforeActivation?: boolean;
    };

/** Errors mapped by the route to 404 (credential not found). */
export class IntegrationCredentialNotFoundError extends Error {
  readonly code = "CREDENTIAL_NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "IntegrationCredentialNotFoundError";
  }
}

type ResolveIntegrationProxyInput = {
  /** Integration package id from `X-Integration-Id` (`@scope/name`). */
  integrationId: string;
  orgId: string;
  spaceId: string;
  actor: Actor;
  /** Optional connection id pin (from `X-Connection-Id`, or a body's `connection_id`). */
  connectionId?: string;
  /** How the caller names `connectionId`; the header when omitted. */
  connectionNaming?: ConnectionNaming;
  /**
   * The call is the remote MCP transport itself: the space's tool policy is the caller's, per
   * tool, and the MCP endpoint is its own to reach. Otherwise the policy applies here: a
   * connection whose auth's `api_call` the space blocked is refused (its `api_upload` too, on a
   * streamed `upload`), and the result names the remote MCP endpoint the call must not reach.
   */
  mcpTransport?: true;
  /** A streamed upload (the `api_upload` door). */
  upload?: true;
} & ProxyCallPath;

interface ResolvedIntegrationProxyCredentials {
  /** `payload.authorizedUris` is rendered for the connection: it decides what matches. */
  payload: ProxyCredentialsPayload;
  /** The auth's declared (unrendered) `authorized_uris`: only its literal hosts share cookies. */
  declaredUris: readonly string[];
  /** The decrypted connection id — used by the route's 401 force-refresh path. */
  connectionId: string;
  /** The `credential_revision` of the decrypted credential, which a 401 rejects. */
  credentialRevision: string;
  authKey: string;
  /** Consecutive upstream rejections counted before this call (`upstreamRejectionStreak`). */
  rejectionStreak: number;
  /** Unless `mcpTransport`: the connection's rendered remote MCP endpoint, `null` when it has none. */
  remoteMcp: McpEndpoint | null;
}

/**
 * Live credentials for the credential-proxy. Throws {@link IntegrationCredentialNotFoundError}
 * when there is no usable connection, and the selection's `ApiError` when it has no single answer.
 */
export async function resolveIntegrationProxyCredentials(
  input: ResolveIntegrationProxyInput,
): Promise<ResolvedIntegrationProxyCredentials> {
  const manifest = await loadManifest(input);
  await (input.beforeActivation
    ? assertPlacedInOwnSpace(input.integrationId, input)
    : assertIntegrationActive(input.integrationId, input.spaceId));

  if (isUnauthenticatedIntegration(manifest)) {
    throw new IntegrationCredentialNotFoundError(
      `Integration '${input.integrationId}' declares no auth methods`,
    );
  }

  let connection = await resolveConnection(input, manifest);
  if (!connection) throw new IntegrationCredentialNotFoundError(noConnectionMessage(input));

  // The space's policy refuses before anything is refreshed: a refused call must not touch the credential.
  const policy = input.mcpTransport
    ? null
    : await loadToolPolicy(
        { orgId: input.orgId, spaceId: input.spaceId },
        input.integrationId,
        manifest,
      );
  const assertNotBlocked = (authKey: string): void => {
    if (!policy) return;
    for (const config of getApiCallConfigs(manifest)) {
      if (config.authKey !== authKey) continue;
      const { call, upload } = apiCallGrant(config, "*", new Set(policy.blocks));
      if (!call) throw toolBlockedInSpace(input.integrationId, config.toolName, policy);
      if (input.upload && config.uploadToolName && !upload) {
        throw toolBlockedInSpace(input.integrationId, config.uploadToolName, policy);
      }
    }
  };
  assertNotBlocked(connection.authKey);

  // A credential about to expire is refreshed before it is sent, not after its first 401.
  let payload: ProxyCredentialsPayload | null = null;
  let credentialRevision = connection.credentialRevision;
  const authDef = manifest.auths?.[connection.authKey];
  let outcome: Awaited<ReturnType<typeof refreshConnectionCredential>> | null = null;
  if (authDef) {
    try {
      outcome = await refreshConnectionCredential({
        connection,
        integrationId: input.integrationId,
        manifest,
        authDef,
        trigger: { kind: "expiring" },
      });
    } catch (err) {
      // The stored token may still be valid: a failed pre-check must not fail the call.
      logger.warn("credential-proxy: pre-send refresh failed — serving the stored credential", {
        integrationId: input.integrationId,
        connectionId: connection.id,
        error: getErrorMessage(err),
      });
    }
  }
  // Before the switch: a dead connection's reselection may throw, and nothing else records the provider's reason.
  if (outcome?.status === "dead" || outcome?.status === "retry") {
    logger.warn("credential-proxy: integration credential not refreshed before the call", {
      integrationId: input.integrationId,
      authKey: connection.authKey,
      connectionId: connection.id,
      outcome: outcome.status,
      cause: outcome.cause,
      detail: outcome.detail,
    });
  }
  switch (outcome?.status) {
    case "refreshed":
      // The 401 path names the credential the call carried: the one just written.
      credentialRevision = outcome.credentialRevision;
      payload = payloadOrThrow(input.integrationId, manifest, connection, outcome.fields);
      break;
    case "dead": {
      // Flagged just now: the selection answers as it does for a connection flagged before the call.
      const reselected = await resolveConnection(input, manifest);
      if (!reselected) throw new IntegrationCredentialNotFoundError(noConnectionMessage(input));
      if (reselected.authKey !== connection.authKey) assertNotBlocked(reselected.authKey);
      connection = reselected;
      credentialRevision = connection.credentialRevision;
      break;
    }
    // `kept`: nothing to do. `retry`: the stored credential is served, the upstream decides.
  }

  const remoteMcp: McpEndpoint | null = input.mcpTransport
    ? null
    : renderRemoteSource(manifest, connection.variables);

  return {
    payload: payload ?? buildPayload(input.integrationId, manifest, connection),
    declaredUris: declaredUrisOf(manifest, connection.authKey),
    connectionId: connection.id,
    credentialRevision,
    authKey: connection.authKey,
    rejectionStreak: upstreamRejectionStreak(connection),
    remoteMcp,
  };
}

/**
 * The proxy's reactive 401 path: the payload to replay the call with, after
 * {@link refreshConnectionCredential} judged the rejection of the credential of `rejectedRevision`
 * (`kept`: superseded, so replay with the one the connection holds now).
 *
 * On `retry` / `dead` the proxy relays the upstream 401 with their public {@link CredentialStatus}
 * (`in_use` / `needs_reconnection`); on `null` (nothing accessible serves), with nothing.
 */
export async function forceRefreshIntegrationProxyCredentials(
  input: ResolveIntegrationProxyInput,
  rejectedRevision: string | null,
): Promise<ForcedRefreshResult> {
  const manifest = await loadManifest(input);
  const connection = await resolveConnection(input, manifest);
  if (!connection) return null;

  const authDef = manifest.auths?.[connection.authKey];
  if (!authDef) return null;
  const outcome = await refreshConnectionCredential({
    connection,
    integrationId: input.integrationId,
    manifest,
    authDef,
    trigger: {
      kind: "rejected",
      revision: rejectedRevision,
      reach: { spaceId: input.spaceId, actor: input.actor },
    },
  });
  let fields: Record<string, string> | null;
  switch (outcome.status) {
    case "refreshed":
      fields = outcome.fields;
      break;
    case "kept":
      fields = decryptStoredCredential(
        () => decryptCredentialsToStringMap(connection.credentialsEncrypted),
        {
          connectionId: connection.id,
          packageId: input.integrationId,
          authKey: connection.authKey,
        },
      );
      break;
    case "retry":
    case "dead":
      logger.warn("credential-proxy: integration credential not refreshed — relaying the 401", {
        integrationId: input.integrationId,
        authKey: connection.authKey,
        connectionId: connection.id,
        outcome: outcome.status,
        cause: outcome.cause,
        detail: outcome.detail,
      });
      return {
        kind: "verdict",
        credential:
          outcome.status === "dead"
            ? { status: "needs_reconnection", cause: outcome.cause }
            : { status: "in_use", cause: outcome.cause, ...outcome.rejections },
      };
  }
  if (!fields) return null;
  const payload = buildPayloadFromFields(
    manifest,
    connection.authKey,
    fields,
    connection.variables,
  );
  return payload ? { kind: "replay", payload } : null;
}

/** One connection a call outside a run may use (`GET /api/credential-proxy/connections`). */
export interface ConnectionOutsideRun {
  integration_package_id: string;
  connection_id: string;
  label: string;
  owned_by_actor: boolean;
  auth_key: string;
  scopes_granted: string[];
  /** {@link listedAuthorizedUris}: never a value of the connection's credential. */
  authorized_uris: string[];
  allow_all_uris: boolean;
  /** A call binding it answers `409 needs_reconnection` until its owner reconnects it. */
  needs_reconnection: boolean;
  call_permission_required: boolean;
}

/**
 * The integrations a call outside a run considers: those of the organization (system ones
 * included) active in the space, less the ones part of the run itself (`isPartOfRun`: bound to the
 * runtime, or the run's workspace), whose tools exist only inside a run.
 */
export async function activeIntegrationIds(scope: SpaceScope): Promise<string[]> {
  return (await listActivePackages(scope.orgId, [scope.spaceId], "integration"))
    .filter((row) => !isPartOfRun(row.draftManifest))
    .map((row) => row.id);
}

/** Throw `notFound` unless a call outside a run considers the integration ({@link activeIntegrationIds}). */
export async function assertActiveOutsideRun(
  scope: SpaceScope,
  integrationId: string,
): Promise<void> {
  if (!(await activeIntegrationIds(scope)).includes(integrationId)) {
    throw notFound(`Integration '${integrationId}' is not active in this space`);
  }
}

/**
 * What a call outside a run may use under `reach`. It decrypts nothing: a model reads it. Only the
 * manifests of the active integrations the caller reaches a connection of are read.
 */
export async function listConnectionsOutsideRun(
  scope: SpaceScope,
  actor: Actor,
  reach: ProxyReach,
): Promise<ConnectionOutsideRun[]> {
  const [rows, activeIds] = await Promise.all([
    listReachableConnections({ spaceId: scope.spaceId, actor }, reach),
    activeIntegrationIds(scope),
  ]);
  const connected = new Set(rows.map((row) => row.integrationId));
  const manifests = await publishedManifests(
    scope.orgId,
    activeIds.filter((id) => connected.has(id)),
  );
  return projectConnectionsOutsideRun(scope.spaceId, actor, reach, rows, manifests);
}

/**
 * The published manifest of each of `integrationIds` that has one: the version a call outside a
 * run is authorized against.
 */
export function publishedManifests(
  orgId: string,
  integrationIds: readonly string[],
): Promise<Map<string, IntegrationManifest>> {
  return readPublishedIntegrationManifests(integrationIds, orgId).then(
    ({ manifests }) => manifests,
  );
}

/**
 * {@link listConnectionsOutsideRun}, over the integrations of `manifests` alone: those active in
 * the space, each with its published manifest, as the caller read them.
 */
export async function connectionsOutsideRun(
  scope: SpaceScope,
  actor: Actor,
  reach: ProxyReach,
  manifests: ReadonlyMap<string, IntegrationManifest>,
): Promise<ConnectionOutsideRun[]> {
  const rows = await listReachableConnections({ spaceId: scope.spaceId, actor }, reach);
  return projectConnectionsOutsideRun(scope.spaceId, actor, reach, rows, manifests);
}

/** The connections of `rows` a call outside a run may use, over the integrations of `manifests`. */
async function projectConnectionsOutsideRun(
  spaceId: string,
  actor: Actor,
  reach: ProxyReach,
  rows: Awaited<ReturnType<typeof listReachableConnections>>,
  manifests: ReadonlyMap<string, IntegrationManifest>,
): Promise<ConnectionOutsideRun[]> {
  const spaceDefaults = await listSpaceDefaultsForResolver(spaceId);
  const listed = rows.flatMap((row): ConnectionOutsideRun[] => {
    const authDef = manifests.get(row.integrationId)?.auths?.[row.authKey] as
      AfpsManifestAuth | undefined;
    if (!authDef) return [];
    const spaceDefault = spaceDefaults[row.integrationId];
    const enforcedMembers = spaceDefault?.enforce ? spaceDefault.connectionIds : null;
    if (reach === "usable" && enforcedMembers && !enforcedMembers.includes(row.id)) return [];
    return [
      {
        integration_package_id: row.integrationId,
        connection_id: row.id,
        label: row.label,
        owned_by_actor: actorOwns(actor, row),
        auth_key: row.authKey,
        scopes_granted: row.scopesGranted,
        authorized_uris: listedAuthorizedUris(authDef, connectionVariablesOf(row.variables)),
        allow_all_uris: authDef.allow_all_uris === true,
        needs_reconnection: row.needsReconnection,
        call_permission_required: reach === "own" && enforcedMembers !== null,
      },
    ];
  });
  // Grouped by integration; within one, oldest first.
  return listed.sort((a, b) => a.integration_package_id.localeCompare(b.integration_package_id));
}

/** An integration active in the space, with what a call outside a run naming no connection gets. */
export interface IntegrationOutsideRun {
  integration_package_id: string;
  display_name: string;
  /** What a call naming no connection gets ({@link proxyConnectionVerdict}). */
  proxy_connection: { status: ProxyConnectionStatus; imposed: boolean };
  /** The selection's item behind a refusal, with its `connect_url` when the caller asks for one. */
  refusal?: ResolutionFieldError;
}

/**
 * The integrations of `manifests` (active in the space, each with its published manifest), each
 * with the verdict of a call outside a run naming no connection, judged against that version
 * under `reach`. With `connectOffers`, a refusal item a connect flow clears carries its
 * `connect_url`, minted by the run launch's one minter under its policy (`attachConnectOffers`).
 */
export async function integrationsOutsideRun(
  scope: SpaceScope,
  actor: Actor,
  reach: ProxyReach,
  connectOffers: ConnectOfferPolicy | null,
  manifests: ReadonlyMap<string, IntegrationManifest>,
): Promise<IntegrationOutsideRun[]> {
  const verdicts = await proxyConnectionVerdicts(manifests, {
    spaceId: scope.spaceId,
    actor,
    reach,
  });
  const refusals = verdicts.flatMap((verdict) => (verdict.refusal ? [verdict.refusal] : []));
  const offered = connectOffers
    ? await attachConnectOffers({ errors: refusals, scope, actor, policy: connectOffers })
    : refusals;
  // `offered` holds the refusals in verdict order.
  let next = 0;
  return verdicts.map(({ integrationId, manifest, status, imposed, refusal }) => ({
    integration_package_id: integrationId,
    display_name: manifest.display_name ?? manifest.name,
    proxy_connection: { status, imposed },
    ...(refusal ? { refusal: offered[next++]! } : {}),
  }));
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

/**
 * Why no connection answers. Outside a run the wording depends only on whether an id was named,
 * never on whose row it names or whether it exists.
 */
export function noConnectionMessage(
  input: Pick<ResolveIntegrationProxyInput, "integrationId" | "connectionId" | "connectionNaming"> &
    ({ run: Pick<ProxyRunSelection, "id">; reach?: never } | { reach: ProxyReach; run?: never }),
): string {
  const { integrationId, run } = input;
  if (run) return `Run '${run.id}' binds no usable connection of integration '${integrationId}'`;
  const named = connectionParam(input.connectionNaming).label;
  if (input.reach === "usable") {
    return input.connectionId
      ? `${named} names no connection of integration '${integrationId}' usable in this space`
      : `No connection of integration '${integrationId}' is usable in this space`;
  }
  const subject = input.connectionId
    ? `${named} names none of your own connections of integration '${integrationId}' usable in this space`
    : `You have no connection of integration '${integrationId}' usable in this space`;
  return (
    `${subject}. A connection shared into the space is reached by a caller holding ` +
    `credential-proxy:call, or through an agent run the platform executes.`
  );
}

async function loadManifest(input: ResolveIntegrationProxyInput): Promise<IntegrationManifest> {
  const { integrationId } = input;
  const frozen = input.run ? await input.run.frozenVersion() : (input.version ?? null);
  const res = await readIntegrationManifestForProxy(integrationId, input.orgId, frozen);
  if (res.ok) return res.manifest;
  switch (res.failure.kind) {
    case "not_found":
      throw new IntegrationCredentialNotFoundError(`Integration '${integrationId}' not found`);
    case "not_published":
      throw new IntegrationCredentialNotFoundError(
        `Integration '${integrationId}' has no published version; publish it before calling it through the credential proxy`,
      );
    case "not_integration":
      throw new IntegrationCredentialNotFoundError(
        `Package '${integrationId}' is not an integration`,
      );
    case "invalid_manifest":
      // Both halves carry the issues: the log for the operator, the thrown
      // message because it travels to the agent as a `credential_not_found`
      // (`credential-proxy/core.ts`) — the only channel a run has for finding
      // out why its integration went away. Schema issues name manifest fields,
      // never credentials, so nothing secret rides along.
      logger.warn("credential-proxy: integration manifest fails validation", {
        integrationId,
        issues: res.failure.issues,
      });
      throw new IntegrationCredentialNotFoundError(
        `Integration '${integrationId}' has an invalid manifest: ${res.failure.issues}`,
      );
  }
}

function resolveConnection(
  input: ResolveIntegrationProxyInput,
  manifest: IntegrationManifest,
): Promise<ResolvedConnectionRow | null> {
  return selectAccessibleConnection(input.integrationId, manifest, input.connectionId ?? null, {
    spaceId: input.spaceId,
    actor: input.actor,
    ...(input.connectionNaming ? { naming: input.connectionNaming } : {}),
    ...(input.run ? { run: input.run } : { reach: input.reach }),
  });
}

function buildPayload(
  integrationId: string,
  manifest: IntegrationManifest,
  connection: ResolvedConnectionRow,
): ProxyCredentialsPayload {
  const fields = decryptStoredCredential(
    () => decryptCredentialsToStringMap(connection.credentialsEncrypted),
    { connectionId: connection.id, packageId: integrationId, authKey: connection.authKey },
  );
  if (!fields) {
    throw new IntegrationCredentialNotFoundError(
      `Failed to decrypt credentials for integration '${integrationId}'`,
    );
  }
  return payloadOrThrow(integrationId, manifest, connection, fields);
}

function payloadOrThrow(
  integrationId: string,
  manifest: IntegrationManifest,
  connection: ResolvedConnectionRow,
  fields: Record<string, string>,
): ProxyCredentialsPayload {
  const payload = buildPayloadFromFields(
    manifest,
    connection.authKey,
    fields,
    connection.variables,
  );
  if (!payload) {
    throw new IntegrationCredentialNotFoundError(
      `Integration '${integrationId}' auth '${connection.authKey}' has no resolvable credentials`,
    );
  }
  return payload;
}

function declaredUrisOf(manifest: IntegrationManifest, authKey: string): readonly string[] {
  return (manifest.auths?.[authKey] as AfpsManifestAuth | undefined)?.authorized_uris ?? [];
}

/**
 * Map an integration auth's decrypted fields + `delivery.http` plan into a
 * {@link ProxyCredentialsPayload}.
 */
function buildPayloadFromFields(
  manifest: IntegrationManifest,
  authKey: string,
  fields: Record<string, string>,
  variables: ConnectionVariables,
): ProxyCredentialsPayload | null {
  const authDef = manifest.auths?.[authKey] as AfpsManifestAuth | undefined;
  if (!authDef) return null;

  const http = authDef.delivery?.http;
  const plan = http
    ? resolveAfpsHttpDelivery(authDef.type, fields, http as ConnectAfpsHttpDelivery, variables)
    : null;

  // Integrations always declare ≥1 authorized_uri unless allow_all_uris is set.
  return buildProxyCredentialsPayload({
    fields,
    plan,
    authorizedUris: renderAuthAuthorizedUris(authDef, fields, variables),
    allowAllUris: authDef.allow_all_uris === true,
  });
}

/**
 * An auth's `authorized_uris` as the listing gives them: rendered from the connection's variables
 * alone. An entry templated on a credential field stays as the manifest declares it — a bare
 * `{$credential.<field>}` entry renders to that field's whole URL, query string included, and the
 * field may be the secret itself. Only {@link buildPayloadFromFields} renders with the credential.
 */
function listedAuthorizedUris(
  authDef: Pick<AfpsManifestAuth, "authorized_uris">,
  variables: ConnectionVariables,
): string[] {
  return (authDef.authorized_uris ?? []).flatMap((pattern) =>
    credentialTemplateRefs(pattern).length > 0
      ? [pattern]
      : renderAuthAuthorizedUris({ authorized_uris: [pattern] }, {}, variables),
  );
}
