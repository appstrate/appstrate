// SPDX-License-Identifier: Apache-2.0

/**
 * The lifecycle of an integration OAuth client (`integration_oauth_clients`): registration, access,
 * defaults, governance, deletion, and the connect-time resolution that reads them. A client has a
 * home space and a reach (`oauth-client-reach.ts`: two axes plus chosen team spaces; the one
 * predicate is `space-reach.ts`); a connection only serves the spaces its minting client reaches.
 *
 * Lock order, ONE protocol for every writer (`lockClientWriteScope`), the same as the offer
 * writers' (`setOrgOffer`: packages, then organization):
 *   1. the integration's `packages` row FOR SHARE;
 *   2. the organization row: "no key update" for a door that changes a reach (access change),
 *      "share" for one that only reads it (create, adopt, delete, a default);
 *   3. the per-(org, integration, auth) advisory lock, which serialises the defaults;
 *   4. the client row(s);
 *   5. their children: chosen spaces, `space_packages` choices, connections.
 * `updateSpacePackage` re-takes the first two inside it, which is free: a transaction never asks for
 * a lock it already holds. A deletion of a whole space (`deleteSpace`) takes the organization row
 * exclusively, so it locks the packages of its clients' integrations BEFORE it
 * (`lockPackagesOfClientsHomedIn`).
 *
 * Governance fails closed: every write takes a `ClientGovernor`, never an absent one; the
 * platform's own provisioning passes {@link SYSTEM_GOVERNOR}.
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  arrayOverlaps,
  type SQL,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnections,
  integrationConnectionShares,
  integrationOauthClientSpaces,
  integrationOauthClients,
  integrationPins,
  packages,
  schedules,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { encryptCredentials, decryptCredentials } from "@appstrate/connect";
import type { AuthorizationServerBinding, ResolvedOAuthClient } from "@appstrate/connect";
import type { IntegrationOAuthClient } from "@appstrate/shared-types";
import type { OAuthClientPersonalSpaces } from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { acquiresByConnectLogin } from "@appstrate/core/integration";
import {
  isUniqueViolation,
  isUuid,
  lockOrganizationRow,
  type DbOrTx,
  type Tx,
} from "../lib/db-helpers.ts";
import { ApiError, conflict, forbidden, invalidRequest, notFound } from "../lib/errors.ts";
import {
  decryptForDisplay,
  decryptStoredCredential,
  encryptionKeyUnavailable,
  KEY_UNAVAILABLE,
} from "../lib/stored-credential.ts";
import { authorizationServerTag, taggedCallbackOf } from "../lib/integration-callback-url.ts";
import { issuerOfClientMetadataDocumentRef } from "../lib/integration-client-metadata.ts";
import { actorFromIds } from "../lib/actor.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import {
  listSystemIntegrationClientsFor,
  resolveSystemClientForAuth,
} from "./integration-client-registry.ts";
import {
  hasPerConnectionAuthServer,
  toSupportedTokenEndpointAuthMethod,
  usesAutoProvisionedClient,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import {
  hasOrgAxis,
  loadChosenSpaces,
  reachedSpaceIds,
  reachesEverySpace,
  clientReachesSpaceSql,
  type ClientAccess,
  type ClientAxes,
} from "./oauth-client-reach.ts";
import { loadReachSpaces, reachesSpace, type ReachSpace } from "./space-reach.ts";
import {
  assertConnectionsUnpinned,
  deletedConnectionOwner,
  forgetDeletedConnection,
  loadManifestOrThrow,
  lookupAuth,
  schedulesByPinNaming,
  schedulesIn,
} from "./integration-connections.ts";
import { disableForeignSchedules, schedulesNamingAny } from "./schedules-naming-connection.ts";
import { assertSpaceInScope } from "./space-lookup.ts";
import { lockPlaceablePackage, updateSpacePackage } from "./space-packages.ts";
import { recordAudit, recordAuditFromContext } from "./audit.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types/index.ts";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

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
// Governance
// ─────────────────────────────────────────────

/** What the caller holds, as client governance reads it. */
export interface ClientGovernor {
  /** `org-integrations:configure`: an axis of the whole organization, the org default. */
  configuresOrg: boolean;
  /** `integrations:configure` in `spaceId`. */
  configuresSpace(spaceId: string): Promise<boolean> | boolean;
}

/** A client as governance reads it: its home, its axes, and whether it is the platform's. */
interface GovernedClient {
  homeSpaceId: string;
  personalSpaces: OAuthClientPersonalSpaces;
  allTeamSpaces: boolean;
  autoProvisioned: boolean;
  systemClientRef: string | null;
}

/** The write actions a caller holds on one client, as the lists offer them and the services enforce them. */
export interface ClientActions {
  edit: boolean;
  delete: boolean;
  manage_access: boolean;
}

/**
 * Who governs a client: with an axis of the organization, `org-integrations:configure`; otherwise
 * `integrations:configure` in its home. A machine client is never edited, its reach never changes,
 * and only an organization administrator deletes it.
 */
async function clientActions(
  client: GovernedClient,
  governor: ClientGovernor,
): Promise<ClientActions> {
  if (client.autoProvisioned) {
    return { edit: false, delete: governor.configuresOrg, manage_access: false };
  }
  const governs = hasOrgAxis(client)
    ? governor.configuresOrg
    : await governor.configuresSpace(client.homeSpaceId);
  return {
    edit: governs && client.systemClientRef === null,
    delete: governs,
    manage_access: governs,
  };
}

/**
 * The platform acting on its own account (DCR auto-provisioning): it governs every client. Never
 * built from a request.
 */
export const SYSTEM_GOVERNOR: ClientGovernor = {
  configuresOrg: true,
  configuresSpace: () => true,
};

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
  executor: DbOrTx,
): Promise<IntegrationOAuthClientWithSecret[]> {
  const chosen = await loadChosenSpaces(
    rows.map((row) => row.id),
    executor,
  );
  return rows.map((row) => projectClientWithSecret(row, chosen.get(row.id) ?? []));
}

async function projectClient(
  row: IntegrationOAuthClientRow,
  executor: DbOrTx,
): Promise<IntegrationOAuthClientWithSecret> {
  return (await projectClients([row], executor))[0]!;
}

/**
 * The chosen spaces of a client as `seen` shows them: a caller learns of the team spaces it can see
 * and no others. The one filter of every client read model.
 */
function visibleSpaceIds(spaceIds: readonly string[], seen: ReadonlySet<string>): string[] {
  return spaceIds.filter((id) => seen.has(id));
}

/**
 * Project a `…WithSecret` record into the public wire shape: drops the secret, and an adopted
 * system client's `client_id` (its fingerprint stands for it); `space_ids` keeps the spaces in
 * `seen`, the ones the caller can see.
 */
export function toPublicClient(
  client: IntegrationOAuthClientWithSecret,
  seen: ReadonlySet<string>,
): IntegrationOAuthClient {
  const {
    clientSecret: _clientSecret,
    isDefault: _isDefault,
    autoProvisioned: _auto,
    issuer: _issuer,
    secretKeyUnavailable: _secretKeyUnavailable,
    systemClientUnavailable: _systemClientUnavailable,
    ...rest
  } = client;
  return {
    ...rest,
    space_ids: visibleSpaceIds(client.space_ids, seen),
    client_id: publicClientId(client),
  };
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
async function defaultSpaceOf(orgId: string, executor: DbOrTx): Promise<string> {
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
  executor: DbOrTx,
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
  executor: DbOrTx,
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
  const reaching = await loadScopeClients(scope, packageId, authKey, "selectable", db);
  return {
    ...defaultsOf(reaching, await readSpaceChoice(scope, packageId, authKey, db)),
    spaceHasOwnClients: reaching.some((c) => !c.isDefault),
  };
}

/** The auto-provisioned client of `(packageId, authKey, issuer)` (at most one, `idx_ioc_one_auto`). */
export async function getAutoProvisionedClient(
  org: OrgScope,
  packageId: string,
  authKey: string,
  issuer: string | null,
  executor: DbOrTx,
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
 * by manual clients with no default to use. Third in the order of the module header; a writer takes
 * it through {@link lockClientWriteScope}, never alone.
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

/**
 * The first three locks of every client writer, in the order of the module header: the
 * integration's `packages` row FOR SHARE, the organization row (`"no key update"` for a door that
 * changes a reach, `"share"` for one that only reads it), then the per-auth advisory lock. Taking
 * them up front is what lets `updateSpacePackage`, which asks for the first two again, ask for
 * nothing new.
 */
async function lockClientWriteScope(
  tx: Tx,
  orgId: string,
  integrationId: string,
  authKey: string,
  organizationRow: "share" | "no key update",
): Promise<void> {
  await lockPlaceablePackage(tx, orgId, integrationId, "share");
  await lockOrganizationRow(tx, orgId, organizationRow);
  await lockOrgClientTier(tx, orgId, integrationId, authKey);
}

/**
 * The `packages` rows of the integrations of the clients matching `where`, FOR SHARE in id order:
 * the first lock of the order, for a writer that takes the organization row before it can know
 * which integrations it will touch (a space deletion holds that row exclusively). A client written
 * between this read and the organization row is not covered: that is the one window the order has.
 */
export async function lockPackagesOfClients(tx: Tx, orgId: string, where: SQL): Promise<void> {
  const rows = await tx
    .selectDistinct({ integrationId: integrationOauthClients.integrationId })
    .from(integrationOauthClients)
    .where(and(eq(integrationOauthClients.orgId, orgId), where))
    .orderBy(asc(integrationOauthClients.integrationId));
  if (rows.length === 0) return;
  await tx
    .select({ id: packages.id })
    .from(packages)
    .where(
      inArray(
        packages.id,
        rows.map((r) => r.integrationId),
      ),
    )
    .orderBy(asc(packages.id))
    .for("share");
}

/** {@link lockPackagesOfClients} for the clients homed in `spaceId`: a space deletion's. */
export function lockPackagesOfClientsHomedIn(tx: Tx, orgId: string, spaceId: string) {
  return lockPackagesOfClients(tx, orgId, eq(integrationOauthClients.homeSpaceId, spaceId));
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
  axes: ClientAxes | undefined,
  executor: DbOrTx,
): Promise<{ homeSpaceId: string; access: ClientAccess }> {
  if (!isSpaceScope(scope)) {
    return { homeSpaceId: await defaultSpaceOf(scope.orgId, executor), access: WHOLE_ORGANIZATION };
  }
  return { homeSpaceId: scope.spaceId, access: axes ? { ...axes, spaceIds: [] } : HOME_ONLY };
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
    /** Who creates it, judged against the access it asks for; the platform passes {@link SYSTEM_GOVERNOR}. */
    governor: ClientGovernor;
    autoProvisioned?: boolean;
    issuer?: string | null;
    access?: ClientAxes;
  },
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
  return projectClient(row, db);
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
  requested: ClientAxes | undefined,
  governor: ClientGovernor,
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
  const answered = await answeredGovernor(governor, isSpaceScope(scope) ? [scope.spaceId] : []);
  return db.transaction(async (tx) => {
    // The organization row shared: the reach read below (`loadReachSpaces`, `reachedSpaceIds`)
    // holds until commit, so no space is created or converted under it.
    await lockClientWriteScope(tx, scope.orgId, packageId, authKey, "share");
    const { homeSpaceId, access } = await newClientPlacement(scope, requested, tx);
    const all = await loadReachSpaces(scope.orgId, tx);
    await assertAccessChangeAllowed(answered, homeSpaceId, null, access);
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

/** A space chosen one by one is a team space of the organization, never the client's home. */
function assertChosenSpace(spaceId: string, homeSpaceId: string, all: readonly ReachSpace[]): void {
  const space = all.find((s) => s.id === spaceId);
  if (!space) {
    throw invalidRequest(`Space '${spaceId}' is not a space of this organization`, "spaceId");
  }
  if (space.kind !== "team") {
    throw invalidRequest(
      `Space '${spaceId}' is a personal space: a client enters personal spaces only through personal_spaces`,
      "spaceId",
    );
  }
  if (spaceId === homeSpaceId) {
    throw invalidRequest(
      `Space '${spaceId}' is the client's home: it is always reached`,
      "spaceId",
    );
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

/**
 * Refuse a write on `client` the caller does not hold ({@link clientActions}). The governor is
 * required: there is no path on which a missing one lets a write through.
 */
async function assertClientAction(
  client: GovernedClient & { id: string },
  governor: ClientGovernor,
  action: keyof ClientActions,
): Promise<void> {
  const actions = await clientActions(client, governor);
  if (actions[action]) return;
  throw forbidden(
    hasOrgAxis(client) || client.autoProvisioned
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
  opts: { governor: ClientGovernor; access?: ClientAxes },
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
  return projectClient(row, db);
}

/** The unique index that holds one adoption of a system client per home space. */
const ADOPTION_INDEX = "idx_ioc_one_adoption";

/** The client `clientId` of `packageId` in `orgId`, or 404. */
async function loadClientRow(
  orgId: string,
  packageId: string,
  clientId: string,
  executor: DbOrTx,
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
 * `governor`: the caller, refused (403) unless it governs the client ({@link clientActions}), judged
 * on the row under its lock.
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
  governor: ClientGovernor,
): Promise<{
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
}> {
  // Only a manual client reaches an edit (auto-provisioned ones are refused below).
  assertRedirectUriNotReserved(input.redirectUri, false);
  const read = await loadClientRow(orgId, packageId, clientId, db);
  const answered = await answeredGovernor(governor, [read.homeSpaceId]);
  return db.transaction(async (tx) => {
    await lockClientWriteScope(tx, orgId, packageId, read.authKey, "share");
    const existingRow = await loadClientRow(orgId, packageId, clientId, tx, "update");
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
    await assertClientAction(existingRow, answered, "edit");
    const previous = await projectClient(existingRow, tx);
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

    const [row] = await tx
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
    return { previous, client: await projectClient(row, tx) };
  });
}

/** An access change: the client before and after, and the spaces it entered and stopped reaching. */
interface ClientAccessChange {
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
  /** False when the access was already what the request asked: nothing was written. */
  changed: boolean;
  /** The spaces the client reached before and no longer reaches. */
  leftSpaceIds: string[];
  /** The spaces the client did not reach before and reaches now. */
  enteredSpaceIds: string[];
  /** Schedules disabled in those spaces, their connection no longer serving there. */
  disabledScheduleIds: string[];
}

/** The team spaces of the organization but `homeSpaceId`, sorted: what `all_team_spaces` reaches. */
function teamSpacesBesides(homeSpaceId: string, all: readonly ReachSpace[]): string[] {
  return all
    .filter((space) => space.kind === "team" && space.id !== homeSpaceId)
    .map((space) => space.id)
    .sort();
}

/** What a door asks of the access: the state after, from the state before. */
type AccessDerivation = (
  before: ClientAccess,
  ctx: { homeSpaceId: string; all: readonly ReachSpace[] },
) => ClientAccess;

/**
 * Set a manual client's two axes (`PUT …/oauth-clients/{id}/access`). Turning `all_team_spaces` on
 * absorbs the chosen spaces (they are reached anyway); turning it off KEEPS every team space it
 * reached (the home aside) as a chosen space, as an offer does (`keepTeamSpaces`), whatever else
 * the request holds. Narrowing the personal axis withdraws, as {@link changeClientAccess} says.
 */
export function setIntegrationOAuthClientAccess(
  orgId: string,
  packageId: string,
  clientId: string,
  axes: ClientAxes,
  governor: ClientGovernor,
): Promise<ClientAccessChange> {
  return changeClientAccess(
    orgId,
    packageId,
    clientId,
    governor,
    (before, { homeSpaceId, all }) => ({
      ...axes,
      spaceIds: axes.allTeamSpaces
        ? []
        : before.allTeamSpaces
          ? teamSpacesBesides(homeSpaceId, all)
          : before.spaceIds,
    }),
  );
}

/**
 * Choose one team space for a manual client (`PUT …/oauth-clients/{id}/shares/{spaceId}`): a no-op
 * where it already reaches it (every team space, or this one chosen). Adding needs
 * `integrations:configure` in that space too.
 */
export function addIntegrationOAuthClientSpace(
  orgId: string,
  packageId: string,
  clientId: string,
  spaceId: string,
  governor: ClientGovernor,
): Promise<ClientAccessChange> {
  return changeClientAccess(
    orgId,
    packageId,
    clientId,
    governor,
    (before) =>
      before.allTeamSpaces
        ? before
        : { ...before, spaceIds: [...new Set([...before.spaceIds, spaceId])].sort() },
    spaceId,
  );
}

/**
 * Withdraw one team space from a manual client (`DELETE …/oauth-clients/{id}/shares/{spaceId}`): a
 * no-op where it is not chosen. While `all_team_spaces` is on, the other team spaces it covered
 * become chosen spaces and the flag clears, which is a change of the organization axis.
 */
export function removeIntegrationOAuthClientSpace(
  orgId: string,
  packageId: string,
  clientId: string,
  spaceId: string,
  governor: ClientGovernor,
): Promise<ClientAccessChange> {
  return changeClientAccess(
    orgId,
    packageId,
    clientId,
    governor,
    (before, { homeSpaceId, all }) =>
      before.allTeamSpaces
        ? {
            ...before,
            allTeamSpaces: false,
            spaceIds: teamSpacesBesides(homeSpaceId, all).filter((id) => id !== spaceId),
          }
        : { ...before, spaceIds: before.spaceIds.filter((id) => id !== spaceId) },
    spaceId,
  );
}

/**
 * The one writer of a manual client's access, behind three doors that each build only the state
 * `derive` returns, from the state before, under the row's lock. `targetSpaceId` is the space a
 * share door names: validated as a chosen space (400) and read for governance up front. Governed
 * per {@link assertAccessChangeAllowed}. Reaching every space with no org default makes it the
 * default; the org default narrowed is refused (409 `default_client_in_use`) while another client
 * reaches every space, and otherwise drops the flag. Every space it reaches with no choice and no
 * org default to inherit chooses it.
 *
 * Narrowing the personal axis and dropping a chosen space withdraw: in each space it leaves, the
 * choices naming it are cleared (the space inherits, or takes its oldest remaining client), the
 * shares of the connections it minted are withdrawn (409 `connection_pinned` while an admin pin or
 * org default there names one) and the schedules naming them there disabled.
 */
async function changeClientAccess(
  orgId: string,
  packageId: string,
  clientId: string,
  governor: ClientGovernor,
  derive: AccessDerivation,
  targetSpaceId?: string,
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
  const answered = await answeredGovernor(governor, [
    read.homeSpaceId,
    ...((await loadChosenSpaces([read.id], db)).get(read.id) ?? []),
    ...(targetSpaceId === undefined ? [] : [targetSpaceId]),
  ]);
  return db.transaction(async (tx) => {
    // The org row orders this with space creation, which reads the axes after it.
    await lockClientWriteScope(tx, orgId, packageId, read.authKey, "no key update");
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
    if (targetSpaceId !== undefined) assertChosenSpace(targetSpaceId, row.homeSpaceId, all);
    const after = derive(before, { homeSpaceId: row.homeSpaceId, all });
    await assertAccessChangeAllowed(answered, row.homeSpaceId, before, after);
    const changed =
      before.personalSpaces !== after.personalSpaces ||
      before.allTeamSpaces !== after.allTeamSpaces ||
      before.spaceIds.join() !== after.spaceIds.join();
    if (!changed) {
      return {
        previous,
        client: previous,
        changed,
        leftSpaceIds: [],
        enteredSpaceIds: [],
        disabledScheduleIds: [],
      };
    }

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
      changed,
      leftSpaceIds: left,
      enteredSpaceIds: entered,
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
 * the spaces among `spacesSeen` (the caller's) that chose it. Every client's `space_ids` names only
 * the spaces among `spacesSeen`. Auto-provisioned clients are listed
 * for deletion, never as the default. `governor` computes each client's `actions`.
 */
export async function listIntegrationClients(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  governor: ClientGovernor,
  spacesSeen: ReadonlySet<string>,
): Promise<IntegrationClientList> {
  await assertListScope(scope, packageId, authKey);
  const listed = await loadScopeClients(scope, packageId, authKey, "all", db);
  const manual = listed.filter((c) => !c.autoProvisioned);
  const choiceId = isSpaceScope(scope)
    ? await readSpaceChoice(scope, packageId, authKey, db)
    : null;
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
        spacesSeen,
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
  seen: ReadonlySet<string>,
  defaultInSpaceIds?: string[],
): IntegrationClientDescriptor {
  return {
    client_ref: client.id,
    home_space_id: client.home_space_id,
    personal_spaces: client.personal_spaces,
    all_team_spaces: client.all_team_spaces,
    space_ids: visibleSpaceIds(client.space_ids, seen),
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
  executor: DbOrTx,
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
  return requireUsableClient(scope, integrationId, authKey, clientRef, db);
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
    await lockClientWriteScope(tx, scope.orgId, integrationId, authKey, "share");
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
    await lockClientWriteScope(tx, org.orgId, integrationId, authKey, "share");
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

/** What a deletion of a client reports. */
interface ClientDeletion {
  client: IntegrationOAuthClient;
  deletedConnections: number;
  disabledScheduleIds: string[];
}

/**
 * Delete one client, by id wherever it is homed, with the connections it minted. The org default
 * is kept while another manual client reaches every space (`default_client_in_use`). The space
 * choices naming it go with it: those spaces inherit the org default or, with none, take their
 * oldest remaining client. `governor`: refused (403) unless it may delete ({@link clientActions}),
 * judged on the row under its lock.
 */
export async function deleteIntegrationOAuthClient(
  orgId: string,
  packageId: string,
  clientId: string,
  governor: ClientGovernor,
): Promise<ClientDeletion> {
  const read = await loadClientRow(orgId, packageId, clientId, db);
  const answered = await answeredGovernor(governor, [read.homeSpaceId]);
  return db.transaction(async (tx) => {
    await lockClientWriteScope(tx, orgId, packageId, read.authKey, "share");
    return deleteClientInTx(tx, orgId, packageId, clientId, answered);
  });
}

/**
 * {@link deleteIntegrationOAuthClient} in a transaction that already holds the locks of
 * {@link lockClientWriteScope} (space deletion holds them for each of its clients).
 */
async function deleteClientInTx(
  tx: Tx,
  orgId: string,
  packageId: string,
  clientId: string,
  governor: ClientGovernor,
): Promise<ClientDeletion> {
  const minted = and(
    eq(integrationConnections.orgId, orgId),
    eq(integrationConnections.clientRef, clientId),
  );
  const mintedBefore = await tx
    .select({ id: integrationConnections.id, userId: integrationConnections.userId })
    .from(integrationConnections)
    .where(minted);
  const schedulesByPin = await schedulesByPinNaming(
    tx,
    mintedBefore.map((c) => c.id),
    mintedBefore.flatMap((c) => (c.userId ? [c.userId] : [])),
  );
  // The client, then its rows — the order a connect takes.
  const [client] = await tx
    .select()
    .from(integrationOauthClients)
    .where(clientByIdFilter(orgId, packageId, clientId))
    .for("update");
  if (!client) throw notFound(`OAuth client '${clientId}' not found`);
  await assertClientAction(client, governor, "delete");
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
  const projected = await projectClient(deleted!, tx);
  return {
    // The audit trail records every chosen space, seen or not.
    client: toPublicClient(projected, new Set(projected.space_ids)),
    deletedConnections: deletedConns.length,
    disabledScheduleIds,
  };
}

/** A client the deletion of its home space merged into another one: for the audit. */
export interface MergedClient {
  /** The adoption that was deleted. */
  mergedClientId: string;
  /** The adoption of the same platform client that took its place, and absorbed its reach. */
  keptClientId: string;
  /** The kept adoption's home: where the event is recorded. */
  homeSpaceId: string;
  integrationId: string;
  authKey: string;
  systemClientRef: string;
}

/** What {@link rehomeOrDeleteClientsOf} did, client by client. */
interface HomedClientsOutcome {
  deletedClientIds: string[];
  rehomedClientIds: string[];
  mergedClients: MergedClient[];
}

/**
 * Before space `spaceId` is deleted, each client homed there either moves its home to a space it
 * reaches, merges into the adoption of the same platform client that space already holds, or is
 * deleted with its connections. The candidates are its chosen team spaces (id order), then the
 * organization's default space, and the default space only for a client with an axis of the
 * organization: a client never gains a space it did not reach, and one reaching nothing but its home
 * has no candidate. The first candidate decides: a candidate holding no adoption of the same
 * platform client becomes the home (and leaves the chosen set); one that holds it absorbs the
 * client (`mergeAdoption`). Runs in the deletion's transaction, under the organization row it holds
 * exclusively and the `packages` locks `lockPackagesOfClientsHomedIn` took before it.
 */
export async function rehomeOrDeleteClientsOf(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<HomedClientsOutcome> {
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
  const outcome: HomedClientsOutcome = {
    deletedClientIds: [],
    rehomedClientIds: [],
    mergedClients: [],
  };
  if (homed.length === 0) return outcome;
  const chosen = await loadChosenSpaces(
    homed.map((row) => row.id),
    tx,
  );
  const defaultSpaceId = await defaultSpaceOf(orgId, tx);
  const touchedAuths = new Map<string, { integrationId: string; authKey: string }>();
  for (const row of homed) {
    await lockOrgClientTier(tx, orgId, row.integrationId, row.authKey);
    touchedAuths.set(`${row.integrationId}#${row.authKey}`, {
      integrationId: row.integrationId,
      authKey: row.authKey,
    });
    const spaceIds = chosen.get(row.id) ?? [];
    const target = [
      ...spaceIds,
      ...(hasOrgAxis(row) && !spaceIds.includes(defaultSpaceId) ? [defaultSpaceId] : []),
    ].find((id) => id !== spaceId);
    if (target === undefined) {
      await deleteClientInTx(tx, orgId, row.integrationId, row.id, SYSTEM_GOVERNOR);
      outcome.deletedClientIds.push(row.id);
      continue;
    }
    const kept =
      row.systemClientRef === null
        ? null
        : await adoptionOf(tx, orgId, target, row.integrationId, row.authKey, row.systemClientRef);
    if (kept) {
      await mergeAdoption(tx, row, spaceIds, kept);
      outcome.mergedClients.push({
        mergedClientId: row.id,
        keptClientId: kept.id,
        homeSpaceId: target,
        integrationId: row.integrationId,
        authKey: row.authKey,
        systemClientRef: row.systemClientRef!,
      });
      continue;
    }
    await tx
      .update(integrationOauthClients)
      .set({ homeSpaceId: target, updatedAt: new Date() })
      .where(eq(integrationOauthClients.id, row.id));
    // The new home is never one of the chosen spaces as well.
    await writeChosenSpaces(
      tx,
      row.id,
      orgId,
      spaceIds,
      spaceIds.filter((id) => id !== target),
    );
    outcome.rehomedClientIds.push(row.id);
  }
  // A merge widens a reach, and a deletion removes one: the spaces left with usable clients and
  // no choice take their oldest.
  for (const { integrationId, authKey } of touchedAuths.values()) {
    if ((await orgDefaultId(orgId, integrationId, authKey, tx)) === null) {
      await defaultSpacesToReachingClients(tx, orgId, integrationId, authKey);
    }
  }
  return outcome;
}

/** The adoption of `systemClientRef` homed in `homeSpaceId` for the auth, if any. */
async function adoptionOf(
  tx: Tx,
  orgId: string,
  homeSpaceId: string,
  integrationId: string,
  authKey: string,
  systemClientRef: string,
): Promise<IntegrationOAuthClientRow | null> {
  const [row] = await tx
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        eq(integrationOauthClients.orgId, orgId),
        eq(integrationOauthClients.homeSpaceId, homeSpaceId),
        eq(integrationOauthClients.integrationId, integrationId),
        eq(integrationOauthClients.authKey, authKey),
        eq(integrationOauthClients.systemClientRef, systemClientRef),
      ),
    )
    .limit(1)
    .for("update");
  return row ?? null;
}

/**
 * Fold the adoption `gone` (its home is being deleted) into `kept`, the adoption of the same
 * platform client the target space already holds: the connections `gone` minted and the space
 * choices naming it point to `kept`, `kept` reaches what either reached (the axes OR-ed, the chosen
 * spaces united, every team space absorbing them), it takes the organization default flag if `gone`
 * held it, and `gone` is deleted. Both rows are system adoptions, so no credential changes hands.
 */
async function mergeAdoption(
  tx: Tx,
  gone: IntegrationOAuthClientRow,
  goneSpaceIds: readonly string[],
  kept: IntegrationOAuthClientRow,
): Promise<void> {
  const keptSpaceIds = (await loadChosenSpaces([kept.id], tx)).get(kept.id) ?? [];
  const allTeamSpaces = kept.allTeamSpaces || gone.allTeamSpaces;
  const chosenAfter = allTeamSpaces
    ? []
    : [...new Set([...keptSpaceIds, ...goneSpaceIds])]
        .filter((id) => id !== kept.homeSpaceId)
        .sort();
  await tx
    .update(integrationConnections)
    .set({ clientRef: kept.id })
    .where(
      and(
        eq(integrationConnections.orgId, gone.orgId),
        eq(integrationConnections.clientRef, gone.id),
      ),
    );
  await tx
    .update(spacePackages)
    .set({
      oauthClientDefaults: sql`${spacePackages.oauthClientDefaults} || jsonb_build_object(${gone.authKey}::text, ${kept.id}::text)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(spacePackages.packageId, gone.integrationId),
        sql`${spacePackages.oauthClientDefaults} ->> ${gone.authKey}::text = ${gone.id}::text`,
      ),
    );
  // The flag moves before the row is deleted: one default per auth.
  await tx.delete(integrationOauthClients).where(eq(integrationOauthClients.id, gone.id));
  await tx
    .update(integrationOauthClients)
    .set({
      personalSpaces:
        kept.personalSpaces === "all" || gone.personalSpaces === "all" ? "all" : "none",
      allTeamSpaces,
      isDefault: kept.isDefault || gone.isDefault,
      updatedAt: new Date(),
    })
    .where(eq(integrationOauthClients.id, kept.id));
  await writeChosenSpaces(tx, kept.id, kept.orgId, keptSpaceIds, chosenAfter);
}

/**
 * Record, after a space deletion, the clients it merged: one event per merge, in the home of the
 * adoption that absorbed the other. `ctx` null: the platform acts (the sweeper).
 */
export async function recordClientsMerged(
  ctx: Context<AppEnv> | null,
  orgId: string,
  merged: readonly MergedClient[],
): Promise<void> {
  for (const m of merged) {
    const event = {
      action: "integration.oauth_client.merged",
      resourceType: "integration",
      resourceId: `${m.integrationId}#${m.authKey}#${m.mergedClientId}`,
      after: { keptClientId: m.keptClientId, systemClientRef: m.systemClientRef },
    };
    if (ctx) {
      await recordAuditFromContext(ctx, {
        ...event,
        orgIdOverride: orgId,
        spaceIdOverride: m.homeSpaceId,
      });
    } else {
      await recordAudit({ ...event, orgId, spaceId: m.homeSpaceId, actorType: "system" });
    }
  }
}

/**
 * A personal space just became a team space (`convertPersonalSpaceToTeam`, under the organization
 * row it locks): a client whose only way to reach it was `personal_spaces = 'all'` stops reaching
 * it, and is withdrawn exactly as an access change withdraws it (`leaveSpaces`: the shares of the
 * connections it minted, the schedules that used them, 409 `connection_pinned` while a pin names
 * one; the space's choices naming it are cleared). `lockPackagesOfClients` has already taken the
 * integrations' `packages` rows. Returns the schedules disabled.
 */
export async function withdrawClientsFromConvertedSpace(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<string[]> {
  const losing = await tx
    .select()
    .from(integrationOauthClients)
    .where(
      and(
        eq(integrationOauthClients.orgId, orgId),
        eq(integrationOauthClients.personalSpaces, "all"),
        eq(integrationOauthClients.allTeamSpaces, false),
        ne(integrationOauthClients.homeSpaceId, spaceId),
      ),
    )
    .orderBy(asc(integrationOauthClients.id))
    .for("update");
  const disabled: string[] = [];
  const touchedAuths = new Map<string, { integrationId: string; authKey: string }>();
  for (const row of losing) {
    await lockOrgClientTier(tx, orgId, row.integrationId, row.authKey);
    disabled.push(...(await leaveSpaces(tx, orgId, row.id, [spaceId])));
    await clearChoicesNaming(tx, orgId, row.integrationId, row.authKey, row.id, [spaceId]);
    touchedAuths.set(`${row.integrationId}#${row.authKey}`, {
      integrationId: row.integrationId,
      authKey: row.authKey,
    });
  }
  for (const { integrationId, authKey } of touchedAuths.values()) {
    if ((await orgDefaultId(orgId, integrationId, authKey, tx)) === null) {
      await defaultSpacesToReachingClients(tx, orgId, integrationId, authKey);
    }
  }
  return disabled;
}
