// SPDX-License-Identifier: Apache-2.0

/**
 * The lifecycle of an integration OAuth client (`integration_oauth_clients`): registration, access,
 * defaults, governance, deletion, and the connect-time resolution that reads them. A client has no
 * home of its own: its integration's governor governs it ({@link governsIntegration}), and its
 * integration's home is a space it always reaches (`oauth-client-reach.ts`, the one predicate of
 * `space-reach.ts`).
 *
 * Lock order: ONE for every writer touching these rows, client writers, connection writers, offer
 * writers (`setPackageAccess`), a package's home move, space deletion and conversion alike. A
 * writer skips the steps it does not need and takes none out of order, but for the two exceptions
 * named below:
 *   1. `packages` rows: FOR SHARE in a placement door and a client writer (an integration's),
 *      FOR UPDATE in an offer writer and a home move; the personal-space sweeper locks those
 *      homed in the space;
 *   2. the organization row: "no key update" for a write that changes a reach (access change, an
 *      integration's home move, space creation, conversion or deletion), "share" for one that only
 *      reads it (create, adopt, delete, a default); never "update": an armed schedule write
 *      key-shares it while holding 4;
 *   3. client rows, each auth's advisory lock first ({@link lockAuthClients}, which serialises the
 *      org default flag), then the rows, without which no writer touches their chosen spaces;
 *   4. the governance of each (space, integration) the write may rewrite
 *      (`lockIntegrationGovernances`): an armed schedule write takes it before its rows;
 *   5. the connection owner's `organization_members` row (`assertConnectionShareable`; a role
 *      or membership writer takes it after 2), then space rows;
 *   6. connections;
 *   7. the `space_packages` choices.
 * An organization-level settings write (`updateOrgPackageSettings`) takes 1 FOR SHARE, then its
 * `org_package_settings` row, and nothing else.
 * A reset of spaces' settings to the organization's (`resetSpaceSettings`) takes 1 FOR SHARE, then
 * the spaces' `space_packages` rows (7) in space id order, and nothing else.
 * An organization pin or default write or delete takes the organization's governance key shared,
 * then 4 for every team space, then its row; a reset of spaces to either takes 4 for the spaces it
 * names, then their rows. A conversion takes that key exclusively, then 4 for the space and every
 * integration the organization pins or defaults (`lockGovernanceEnteringTeam`), then the space row,
 * with 1 before the key and, between the key and 4, 2 then the conversations it erases
 * (`docs/architecture/ASSISTANT.md` § "Lock order", which starts with the admission of runs);
 * a team space's creation takes it exclusively, then 2.
 * A pin or default write key-shares the connections it names (6) after 4.
 * A write naming a space and a client locks the client first (`lockMintingClientThenSpaces`). An
 * integration's home move takes 3 and 4 for its clients ({@link lockClientsFollowingHome}) before
 * its home write key-shares the new home's space row. A space deletion locks
 * no client row: it takes 2, which every writer of chosen spaces takes before them, the space's
 * placement rows its cascade deletes, then the space row; the sweeper re-homing an integration
 * drops its new home from its clients' chosen spaces under 1 alone
 * ({@link clientsFollowingSweptHome}).
 * One exception to 7: an armed schedule write locks its agent's placement row
 * (`currentPlacement`) before 4 and 5. So a space deletion locks the placement rows after 2 and
 * before 4; every other writer that holds 4 and then writes a placement row (a client writer
 * clearing choices, whose
 * schedule writes take the organization row "share" first) holds the organization row, which
 * orders it against both.
 * One exception to 4: a writer forgetting connections (a delete, a withdrawal, a client leaving
 * spaces) takes the governance of the member pins naming them before 6
 * (`lockGovernanceOfPinsNaming`), but a member pin written between that read and the row locks is
 * governed after 6 (`forgetDeletedConnection`, `forgetConnectionsInSpaces`): a deadlock with a
 * schedule, pin or default write holding it is detected by Postgres and fails the write, never a
 * race.
 *
 * A space's default client is resolved at read time ({@link resolveSpaceDefault}); no writer
 * materializes one. Governance fails closed: every write takes a `ClientGovernor`; the platform's
 * own provisioning passes {@link SYSTEM_GOVERNOR}.
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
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
import {
  clientServerOf,
  decryptCredentials,
  encryptCredentials,
  resolveOAuthEndpoints,
  servesClient,
} from "@appstrate/connect";
import type {
  AuthorizationServerBinding,
  ClientServer,
  NamedServer,
  ResolvedOAuthClient,
} from "@appstrate/connect";
import { isVariableTemplate } from "@appstrate/afps-shared/connection-variables";
import type { IntegrationOAuthClient, OAuthClientAction } from "@appstrate/shared-types";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  isUniqueViolation,
  isUuid,
  lockOrganizationRow,
  type DbOrTx,
  type Tx,
} from "../lib/db-helpers.ts";
import {
  ApiError,
  conflict,
  forbidden,
  invalidRequest,
  notFound,
  validationFailed,
} from "../lib/errors.ts";
import {
  decryptForDisplay,
  decryptStoredCredential,
  encryptionKeyUnavailable,
  KEY_UNAVAILABLE,
} from "../lib/stored-credential.ts";
import { egressFetchImpl, fetchWithin } from "../lib/egress-host-guard.ts";
import { authorizationServerTag, taggedCallbackOf } from "../lib/integration-callback-url.ts";
import { issuerOfClientMetadataDocumentRef } from "../lib/integration-client-metadata.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import {
  listSystemIntegrationClientsFor,
  resolveSystemClientForAuth,
} from "./integration-client-registry.ts";
import {
  hasPerConnectionAuthServer,
  isClientChoosable,
  toSupportedTokenEndpointAuthMethod,
  usesAutoProvisionedClient,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import {
  clientInOrg,
  integrationHomeSql,
  loadChosenSpaces,
  clientReachesSpaceSql,
  spacesClientsReach,
} from "./oauth-client-reach.ts";
import { clientAvailable, resolveSpaceDefault } from "./oauth-client-defaults.ts";
import {
  assertAccessSpaceIds,
  keepUnnameable,
  loadReachSpaces,
  normalizeAccess,
  reachAccessWire,
  reachDiff,
  sameAccess,
  reachesByAxis,
  spaceKind,
  type ReachAccess,
  type ReachSpace,
} from "./space-reach.ts";
import {
  assertConnectionsUnpinned,
  assertNoOrgLevelNames,
  assertUnpinnedWhereLeaving,
  connectionsLeavingWhereNamed,
  deletedConnectionOwner,
  forgetConnectionsInSpaces,
  forgetDeletedConnection,
  lockGovernanceOfPinsNaming,
  loadManifestOrThrow,
  lookupAuth,
  meetsReconnectTeamAxis,
  schedulesByPinNaming,
  schedulesIn,
  type ReconnectClientNeeds,
} from "./integration-connections.ts";
import { readIntegrationManifestForConnect } from "./integration-service.ts";
import { inIds } from "../lib/sql-lists.ts";
import { schedulesNamingAny } from "./schedules-naming-connection.ts";
import { assertSpaceInScope } from "./space-lookup.ts";
import { lockPlaceablePackage, updateSpacePackage } from "./space-packages.ts";
import { placementRowsWhere } from "./org-package-settings.ts";
import { recordReachChange, recordSystemReachChange } from "./audit.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types/index.ts";
import { PLATFORM_WRITER } from "./assistant/lock.ts";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

/**
 * A client record with its credentials: project with {@link toPublicClient} before responding. On a
 * row that adopted a system client, `client_id` and `clientSecret` are that client's, read from the
 * registry, and `client_id` is a deployment secret: it never leaves through this shape.
 */
export interface IntegrationOAuthClientWithSecret extends Omit<
  IntegrationOAuthClient,
  "access" | "allowed_actions" | "default_in_use"
> {
  /** Every chosen space, seen by the caller or not. */
  access: ReachAccess;
  /** Its integration's home space, always reached; `null` for a system integration. */
  integrationHomeSpaceId: string | null;
  clientSecret: string;
  /** Whether this row is its org's default (`is_default`). */
  isDefault: boolean;
  /** The organization enforces this default on every space (`default_enforced`). */
  defaultEnforced: boolean;
  /** `true` for a DCR-minted machine client. */
  autoProvisioned: boolean;
  /** The server an auto-provisioned client is registered at (AFPS §7.3). */
  issuer: string | null;
  /** The server its credentials were entered for; `null`, not recorded. */
  registeredAt: ClientServer | null;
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
  /** `org-integrations:configure`: the team axis, a system integration. */
  configuresOrg: boolean;
  /** `integrations:configure` in `spaceId`. */
  configuresSpace(spaceId: string): boolean;
}

/** A client as governance reads it: its integration's home, its team axis, whether it is the platform's. */
interface GovernedClient extends Pick<ReachAccess, "allTeamSpaces"> {
  id: string;
  integrationHomeSpaceId: string | null;
  autoProvisioned: boolean;
  systemClientRef: string | null;
}

/** A write a caller may hold on one client, as the reads offer them and the services enforce them. */
type ClientAction = OAuthClientAction;

/**
 * Does `governor` govern the integration homed in `homeSpaceId`, and so its clients? An
 * organization's integration: `integrations:configure` in its home; a system integration (no
 * home): `org-integrations:configure`.
 */
function governsIntegration(governor: ClientGovernor, homeSpaceId: string | null): boolean {
  return homeSpaceId === null ? governor.configuresOrg : governor.configuresSpace(homeSpaceId);
}

/**
 * Why `governor` may not move the home of `packageId`, an integration, from `move.from` to
 * `move.to`, `null` when it may: the home governs the integration's OAuth clients, present or
 * future, and their reach may narrow, so the move needs a governor of both homes.
 */
export function homeMoveRefusal(
  governor: ClientGovernor,
  packageId: string,
  move: { from: string; to: string },
): string | null {
  return governsIntegration(governor, move.from) && governsIntegration(governor, move.to)
    ? null
    : `Moving the home of integration '${packageId}' moves the governance of its OAuth clients: it requires 'integrations:configure' in both its current and its new home space.`;
}

/**
 * The one governance rule of a client's reach: why `governor` may not move a client of the
 * integration homed in `homeSpaceId` from `before` (`null`: a new client) to `after`, `null` when
 * it may. An organization axis on either side needs `org-integrations:configure` AND the
 * integration's governor (as a package's axis needs `<type>:share` in its home and the admin
 * role): an organization administrator holds no authority over a member's personal space (RBAC
 * §3.6). A system integration has no home: `org-integrations:configure` alone. Otherwise the
 * integration's governor decides, chosen spaces included: as a package's `space_ids`, a chosen
 * space asks no permission there, only to be one the caller sees ({@link checkedAccess}).
 */
function accessChangeRefusal(
  governor: ClientGovernor,
  homeSpaceId: string | null,
  before: Pick<ReachAccess, "allTeamSpaces"> | null,
  after: Pick<ReachAccess, "allTeamSpaces">,
): string | null {
  if (after.allTeamSpaces || before?.allTeamSpaces) {
    if (!governor.configuresOrg) {
      return "Only an organization administrator (org-integrations:configure) can make an OAuth client reach every team space, or narrow one that does";
    }
    return governsIntegration(governor, homeSpaceId)
      ? null
      : "An organization axis on an OAuth client also needs a governor of the integration's home space (integrations:configure there)";
  }
  if (governsIntegration(governor, homeSpaceId)) return null;
  return homeSpaceId === null
    ? "Only an organization administrator (org-integrations:configure) governs the OAuth clients of a platform integration"
    : "Only a governor of the integration's home space (integrations:configure there) governs its OAuth clients";
}

/**
 * The writes `governor` holds on `client`: those of its reach's governor ({@link accessChangeRefusal}
 * of the reach as it stands); a machine client is only deleted, by an organization admin.
 */
function clientActions(client: GovernedClient, governor: ClientGovernor): ClientAction[] {
  if (client.autoProvisioned) return governor.configuresOrg ? ["delete"] : [];
  if (accessChangeRefusal(governor, client.integrationHomeSpaceId, client, client) !== null)
    return [];
  return client.systemClientRef === null
    ? ["edit", "delete", "manage_access"]
    : ["delete", "manage_access"];
}

/** The platform acting on its own account (DCR auto-provisioning): it governs every client. */
export const SYSTEM_GOVERNOR: ClientGovernor = {
  configuresOrg: true,
  configuresSpace: () => true,
};

// ─────────────────────────────────────────────
// OAuth client registration (admin)
// ─────────────────────────────────────────────

type IntegrationOAuthClientRow = typeof integrationOauthClients.$inferSelect;

/**
 * Project a client row, with its chosen spaces and its integration's home. A decrypt failure does
 * not throw (the admin list must still load to fix the row): it yields an empty secret beside
 * `has_client_secret: true`, refused by `assertConnectClientUsable`.
 */
function projectClientWithSecret(
  row: IntegrationOAuthClientRow,
  spaceIds: readonly string[],
  integrationHomeSpaceId: string | null,
): IntegrationOAuthClientWithSecret {
  return {
    id: row.id,
    access: {
      allTeamSpaces: row.allTeamSpaces,
      spaceIds: [...spaceIds],
    },
    integrationHomeSpaceId,
    integration_package_id: row.integrationId,
    auth_key: row.authKey,
    last_refresh_error: row.lastRefreshError,
    last_refresh_error_at: row.lastRefreshErrorAt?.toISOString() ?? null,
    isDefault: row.isDefault,
    defaultEnforced: row.defaultEnforced,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.systemClientRef !== null
      ? adoptedCredentials(row, row.systemClientRef)
      : ownCredentials(row)),
  };
}

function ownCredentials(row: IntegrationOAuthClientRow) {
  // A public client stores no ciphertext at all, so there is nothing to decrypt.
  const stored =
    row.clientSecretEncrypted === ""
      ? null
      : decryptForDisplay(
          () => decryptCredentials<{ client_secret?: string }>(row.clientSecretEncrypted),
          { packageId: row.integrationId, authKey: row.authKey, clientId: row.id },
        );
  return {
    client_id: row.clientId,
    client_id_fingerprint: null,
    // Unreadable: "" here, while `has_client_secret` still reads the column.
    clientSecret: stored && stored !== KEY_UNAVAILABLE ? (stored.client_secret ?? "") : "",
    // From the column, never from the decrypt: an unreadable secret is not an absent one, and
    // `assertConnectClientUsable` stops the row rather than send it as public.
    has_client_secret: row.clientSecretEncrypted.length > 0,
    // `null`: the manifest's method applies; never re-derived from the secret.
    token_endpoint_auth_method: row.tokenEndpointAuthMethod ?? null,
    redirect_uri: row.redirectUri,
    autoProvisioned: row.autoProvisioned,
    issuer: row.issuer,
    registeredAt: recordedServer(row),
    secretKeyUnavailable: stored === KEY_UNAVAILABLE,
    system_client_ref: null,
    systemClientUnavailable: false,
  };
}

/**
 * A row that adopted a system client: its credentials are the registry's, re-validated against the
 * row's own `(integration, auth)` so an operator reshuffling `SYSTEM_INTEGRATIONS` never lends one
 * integration another's client. An id the registry no longer serves leaves the row listed and
 * unusable (`assertConnectClientUsable`).
 */
function adoptedCredentials(row: IntegrationOAuthClientRow, systemClientRef: string) {
  const system = resolveSystemClientForAuth(systemClientRef, row.integrationId, row.authKey);
  return {
    client_id: system?.clientId ?? null,
    client_id_fingerprint: system ? fingerprintSystemClientId(system.clientId) : null,
    clientSecret: system?.clientSecret ?? "",
    has_client_secret: system?.clientSecret !== undefined,
    // The entry's declaration, `null` when it defers to the manifest; never inferred.
    token_endpoint_auth_method: system?.tokenEndpointAuthMethod ?? null,
    redirect_uri: null,
    autoProvisioned: false,
    issuer: null,
    registeredAt: null,
    secretKeyUnavailable: false,
    system_client_ref: systemClientRef,
    systemClientUnavailable: system === null,
  };
}

/** Project `rows`, reading their chosen spaces and their integrations' homes, one query each. */
async function projectClients(
  rows: readonly IntegrationOAuthClientRow[],
  executor: DbOrTx,
): Promise<IntegrationOAuthClientWithSecret[]> {
  if (rows.length === 0) return [];
  const chosen = await loadChosenSpaces(
    rows.map((row) => row.id),
    executor,
  );
  const homes = await executor
    .select({ id: packages.id, homeSpaceId: packages.homeSpaceId })
    .from(packages)
    .where(inIds(packages.id, [...new Set(rows.map((row) => row.integrationId))]));
  const homeOf = new Map(homes.map((pkg) => [pkg.id, pkg.homeSpaceId]));
  return rows.map((row) =>
    projectClientWithSecret(row, chosen.get(row.id) ?? [], homeOf.get(row.integrationId) ?? null),
  );
}

async function projectClient(
  row: IntegrationOAuthClientRow,
  executor: DbOrTx,
): Promise<IntegrationOAuthClientWithSecret> {
  return (await projectClients([row], executor))[0]!;
}

/** The chosen spaces of a client as `seen` shows them: the one filter of every client read model. */
function visibleSpaceIds(spaceIds: readonly string[], seen: ReadonlySet<string>): string[] {
  return spaceIds.filter((id) => seen.has(id));
}

/**
 * The public wire shape: no secret, no adopted system client `client_id` (its fingerprint stands
 * for it), the chosen spaces among `seen`, and the writes the caller may make, without the deletion
 * the org default refuses while held ({@link defaultInUse}).
 */
function toPublicClient(
  client: IntegrationOAuthClientWithSecret,
  seen: ReadonlySet<string>,
  allowedActions: ClientAction[],
  inUse: boolean,
): IntegrationOAuthClient {
  const {
    integrationHomeSpaceId: _home,
    clientSecret: _clientSecret,
    isDefault: _isDefault,
    defaultEnforced: _defaultEnforced,
    autoProvisioned: _auto,
    issuer: _issuer,
    registeredAt: _registeredAt,
    secretKeyUnavailable: _secretKeyUnavailable,
    systemClientUnavailable: _systemClientUnavailable,
    ...rest
  } = client;
  return {
    ...rest,
    access: reachAccessWire({
      ...client.access,
      spaceIds: visibleSpaceIds(client.access.spaceIds, seen),
    }),
    allowed_actions: inUse ? allowedActions.filter((a) => a !== "delete") : allowedActions,
    default_in_use: inUse,
    client_id: publicClientId(client),
  };
}

/** {@link toPublicClient} with the writes `governor` may make: what a client write answers. */
export async function publicClient(
  orgId: string,
  client: IntegrationOAuthClientWithSecret,
  governor: ClientGovernor,
  seen: ReadonlySet<string>,
): Promise<IntegrationOAuthClient> {
  const fullReach = await fullReachClientIds(
    db,
    orgId,
    client.integration_package_id,
    client.auth_key,
  );
  return toPublicClient(
    client,
    seen,
    clientActions(governedOf(client), governor),
    defaultInUse(client, fullReach),
  );
}

/** The `client_id` a response may carry: an adopted platform client's is a deployment secret, so `null`. */
function publicClientId(client: IntegrationOAuthClientWithSecret): string | null {
  return client.system_client_ref === null ? client.client_id : null;
}

/** A projected client as governance reads it. */
function governedOf(client: IntegrationOAuthClientWithSecret): GovernedClient {
  return {
    id: client.id,
    integrationHomeSpaceId: client.integrationHomeSpaceId,
    ...client.access,
    autoProvisioned: client.autoProvisioned,
    systemClientRef: client.system_client_ref,
  };
}

/** Where a client list reads from: a space (the clients reaching it) or the organization (all of them). */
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

/** The connections of `orgId` one of `clientIds` minted. */
function mintedBy(orgId: string, clientIds: readonly string[]): SQL {
  return and(
    eq(integrationConnections.orgId, orgId),
    inIds(integrationConnections.clientRef, clientIds),
  )!;
}

/** The client `clientId` of `packageId` in `orgId`. */
function clientByIdFilter(orgId: string, packageId: string, clientId: string): SQL {
  return and(clientInOrg(orgId, clientId), eq(integrationOauthClients.integrationId, packageId))!;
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
 * The clients `scope` sees, decrypted, oldest-first. `selectable`: the manual rows only (an
 * auto-provisioned one is found by {@link getAutoProvisionedClient} alone); `all` adds them.
 */
async function loadScopeClients(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  rows: "selectable" | "all",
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

/** The client a space chose as its default for `(packageId, authKey)`, or `null` when it inherits. */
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

/** A space's default for a connect ({@link resolveSpaceDefault}), and whether manual clients reach it. */
export async function loadConnectDefaults(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
): Promise<Pick<ResolvedOAuthConnect, "spaceDefault" | "spaceHasOwnClients">> {
  const reaching = await loadScopeClients(scope, packageId, authKey, "selectable", db);
  const resolved = resolveSpaceDefault(
    reaching,
    await readSpaceChoice(scope, packageId, authKey, db),
  );
  return {
    spaceDefault: resolved?.client ?? null,
    spaceHasOwnClients: reaching.length > 0,
  };
}

/** The auto-provisioned client of `(packageId, authKey, issuer)` (at most one, `idx_ioc_one_auto`). */
export async function getAutoProvisionedClient(
  org: OrgScope,
  packageId: string,
  authKey: string,
  issuer: string | null,
): Promise<IntegrationOAuthClientWithSecret | null> {
  const [row] = await db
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
  return row ? projectClient(row, db) : null;
}

/**
 * Serialise every client write of `(org, integration, auth)`, so the org default and "another
 * client reaches every space" reads hold until commit. Third in the module header's order.
 */
async function lockAuthClients(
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
 * The first three locks of every client writer, in the module header's order. Taken up front, so
 * `updateSpacePackage`, which asks for the first two again, asks for nothing new. Returns the
 * integration's home, read under its lock (`null`: a system integration).
 */
async function lockClientWriteScope(
  tx: Tx,
  orgId: string,
  integrationId: string,
  authKey: string,
  organizationRow: "share" | "no key update",
): Promise<string | null> {
  const { homeSpaceId } = await lockPlaceablePackage(tx, orgId, integrationId, "share");
  await lockOrganizationRow(tx, orgId, organizationRow);
  await lockAuthClients(tx, orgId, integrationId, authKey);
  return homeSpaceId;
}

/** A client row as {@link lockClientsOfReachChange} returns it. */
type LockedClient = Awaited<ReturnType<typeof lockClientsOfReachChange>>[number];

/** A client as a home move of its integration reads it. */
type FollowingClient = Pick<LockedClient, "id" | "integrationId" | "authKey" | "allTeamSpaces">;

/**
 * A home move of an integration, as its clients follow it ({@link lockClientsFollowingHome}, and
 * {@link clientsFollowingSweptHome} for the sweeper's).
 */
export interface ClientsFollowingHome {
  integrationId: string;
  /** The previous home; `null` for the sweeper's, a space it deletes: no client keeps or leaves it. */
  from: string | null;
  to: string;
  /** The previous home's owner when it is a personal space, which no client audit names by id. */
  fromOwnerUserId: string | null;
  /** Every client of the integration. */
  clients: readonly FollowingClient[];
  /** Those given the previous home as a chosen space: a team space kept, not covered by their axis. */
  keeping: readonly FollowingClient[];
  /** Those that stop reaching the previous home. */
  leaving: readonly FollowingClient[];
  /** Those whose team axis does not cover the new home: they enter it unless they chose it. */
  entering: readonly FollowingClient[];
}

/**
 * The first locks of a home move of `integrationId` (`PUT …/home`), in the module header's order,
 * behind the move's `packages` row FOR UPDATE and organization row: steps 1 to 3 for its clients
 * ({@link lockClientsOfReachChange}), then the governance their leaving the previous home may
 * rewrite. With `keep` and a team space left, each client not reaching it through
 * `all_team_spaces` keeps it as a chosen space; otherwise each client whose team axis does not cover it
 * leaves it. The move writes the home next, then passes the result to {@link moveClientsWithHome}.
 */
export async function lockClientsFollowingHome(
  tx: Tx,
  orgId: string,
  integrationId: string,
  move: { from: string; to: string; keep: boolean },
): Promise<ClientsFollowingHome & { from: string }> {
  const none = {
    integrationId,
    ...move,
    fromOwnerUserId: null,
    clients: [],
    keeping: [],
    leaving: [],
    entering: [],
  };
  if (move.from === move.to) return none;
  const clients = await lockClientsOfReachChange(
    tx,
    orgId,
    and(
      eq(integrationOauthClients.orgId, orgId),
      eq(integrationOauthClients.integrationId, integrationId),
    )!,
  );
  if (clients.length === 0) return none;
  const ends = await tx
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(inArray(spaces.id, [move.from, move.to]));
  // `packages.home_space_id` references the previous home and the caller checked the new one live.
  const previous = ends.find((space) => space.id === move.from)!;
  const next = ends.find((space) => space.id === move.to)!;
  const kind = spaceKind(previous);
  const keepAsChosen = move.keep && kind === "team";
  const keeping = keepAsChosen ? clients.filter((client) => !client.allTeamSpaces) : [];
  const leaving = keepAsChosen
    ? []
    : clients.filter((client) => kind === "personal" || !client.allTeamSpaces);
  const entering = clients.filter((client) => !reachesByAxis(client, next));
  await lockGovernanceOfMinted(
    tx,
    orgId,
    leaving,
    leaving.length > 0 ? [{ spaceId: move.from, integrationId }] : [],
  );
  return {
    integrationId,
    ...move,
    fromOwnerUserId: previous.ownerUserId,
    clients,
    keeping,
    leaving,
    entering,
  };
}

/** A client whose access or reach a home move changed, for its audit. */
interface ClientFollowingHome {
  client: FollowingClient;
  before: ReachAccess;
  after: ReachAccess;
  left: string[];
  entered: string[];
}

/**
 * The integration of `move` is homed in `move.to` now ({@link lockClientsFollowingHome} or
 * {@link clientsFollowingSweptHome} ran first): its clients reach the new home through it, which
 * leaves their chosen spaces ({@link dropChosenHome}); the previous home becomes a chosen space of
 * those keeping it, and those leaving it lose it as a narrowing of their access does
 * ({@link leaveSpaces}). Returns each client whose access or reach changed.
 */
export async function moveClientsWithHome(
  tx: Tx,
  orgId: string,
  move: ClientsFollowingHome,
): Promise<{
  changes: ClientFollowingHome[];
  disabledScheduleIds: string[];
}> {
  if (move.clients.length === 0) return { changes: [], disabledScheduleIds: [] };
  const chosenBefore = await loadChosenSpaces(
    move.clients.map((client) => client.id),
    tx,
  );
  await dropChosenHome(tx, move.integrationId, move.to);
  const previous = move.from === null ? [] : [move.from];
  const keeping = previous.flatMap((spaceId) =>
    move.keeping.map((client) => ({ clientId: client.id, spaceId, orgId })),
  );
  if (keeping.length > 0) await tx.insert(integrationOauthClientSpaces).values(keeping);
  // Judged on the stored state, the home written: a client still reaching the previous home (a
  // personal space its owner's team now feeds) does not leave it.
  const stillReached =
    previous.length > 0 && move.leaving.length > 0
      ? await spacesClientsReach(
          tx,
          move.leaving.map((client) => client.id),
          previous,
        )
      : new Map<string, string[]>();
  const leaving = move.leaving.filter((client) => !stillReached.has(client.id));
  const { disabledScheduleIds } = await leaveSpaces(tx, orgId, leaving, previous);
  const changes = move.clients.flatMap((client) => {
    const was = chosenBefore.get(client.id) ?? [];
    const is = [
      ...was.filter((id) => id !== move.to),
      ...(move.keeping.includes(client) ? previous : []),
    ].sort();
    const left = leaving.includes(client) ? previous : [];
    const entered = move.entering.includes(client) && !was.includes(move.to) ? [move.to] : [];
    if (left.length === 0 && entered.length === 0 && is.join() === was.join()) return [];
    const { allTeamSpaces } = client;
    return [
      {
        client,
        before: { allTeamSpaces, spaceIds: was },
        after: { allTeamSpaces, spaceIds: is },
        left,
        entered,
      },
    ];
  });
  return { changes, disabledScheduleIds };
}

/**
 * Drop `homeSpaceId`, the home of `integrationId` (a package of any type), from the chosen spaces
 * of its clients: they reach it through the integration. The caller holds the package row FOR
 * UPDATE, which every writer of its clients takes first (step 1).
 */
async function dropChosenHome(tx: Tx, integrationId: string, homeSpaceId: string): Promise<void> {
  await tx
    .delete(integrationOauthClientSpaces)
    .where(
      and(
        eq(integrationOauthClientSpaces.spaceId, homeSpaceId),
        inArray(
          integrationOauthClientSpaces.clientId,
          tx
            .select({ id: integrationOauthClients.id })
            .from(integrationOauthClients)
            .where(eq(integrationOauthClients.integrationId, integrationId)),
        ),
      ),
    );
}

/** A client whose access or reach the sweeper's re-homing of its integration changed. */
export interface ClientSweptHome {
  homeSpaceId: string;
  change: ClientFollowingHome;
}

/**
 * The sweeper re-homed `integrationId` (a package of any type) into `homeSpaceId`, out of a personal
 * space it deletes: its clients follow the new home as a move's do ({@link moveClientsWithHome}),
 * none keeping or leaving the deleted space. Returns those whose access or reach changed, for
 * {@link recordClientsSweptHome}. The caller holds the package row FOR UPDATE, which every
 * writer of its clients takes first (step 1).
 */
export async function clientsFollowingSweptHome(
  tx: Tx,
  orgId: string,
  integrationId: string,
  homeSpaceId: string,
): Promise<ClientSweptHome[]> {
  const clients = await tx
    .select({
      id: integrationOauthClients.id,
      integrationId: integrationOauthClients.integrationId,
      authKey: integrationOauthClients.authKey,
      allTeamSpaces: integrationOauthClients.allTeamSpaces,
    })
    .from(integrationOauthClients)
    .where(
      and(
        eq(integrationOauthClients.orgId, orgId),
        eq(integrationOauthClients.integrationId, integrationId),
      ),
    );
  if (clients.length === 0) return [];
  const [home] = await tx
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.id, homeSpaceId))
    .limit(1);
  const { changes } = await moveClientsWithHome(tx, orgId, {
    integrationId,
    from: null,
    to: homeSpaceId,
    fromOwnerUserId: null,
    clients,
    keeping: [],
    leaving: [],
    entering: clients.filter((client) => !reachesByAxis(client, home!)),
  });
  return changes.map((change) => ({ homeSpaceId, change }));
}

/** Record, as the platform, each client the sweeper changed ({@link clientsFollowingSweptHome}). */
export async function recordClientsSweptHome(
  orgId: string,
  clients: readonly ClientSweptHome[],
): Promise<void> {
  for (const { homeSpaceId, change } of clients) {
    await recordSystemReachChange({
      ...homeMoveReachChange(
        { from: null, to: homeSpaceId, fromOwnerUserId: null },
        change,
        "personal_space_swept",
      ),
      orgId,
    });
  }
}

/**
 * Step 4 of the module header for `clients`: the governance of each (space, integration) where a
 * member pin names a connection they minted, and of `also`, in one ordered batch.
 */
async function lockGovernanceOfMinted(
  tx: Tx,
  orgId: string,
  clients: readonly { id: string }[],
  also: readonly { spaceId: string; integrationId: string }[] = [],
): Promise<void> {
  if (clients.length === 0) return;
  const minted = await tx
    .select({ id: integrationConnections.id, userId: integrationConnections.userId })
    .from(integrationConnections)
    .where(
      mintedBy(
        orgId,
        clients.map((client) => client.id),
      ),
    );
  await lockGovernanceOfPinsNaming(
    tx,
    minted.map((c) => c.id),
    [...new Set(minted.flatMap((c) => (c.userId ? [c.userId] : [])))],
    also,
  );
}

/**
 * Steps 1 to 3 of the module header for a reach change of the clients matching `where`: their
 * integrations' `packages` rows FOR SHARE, the organization row "no key update", their auths in
 * (integration, auth) order, then their rows FOR UPDATE in id order, returned. A client written
 * between the first read and the organization row is not covered.
 */
async function lockClientsOfReachChange(tx: Tx, orgId: string, where: SQL) {
  const auths = await tx
    .selectDistinct({
      integrationId: integrationOauthClients.integrationId,
      authKey: integrationOauthClients.authKey,
    })
    .from(integrationOauthClients)
    .where(where)
    .orderBy(asc(integrationOauthClients.integrationId), asc(integrationOauthClients.authKey));
  if (auths.length > 0) {
    await tx
      .select({ id: packages.id })
      .from(packages)
      .where(inIds(packages.id, [...new Set(auths.map((auth) => auth.integrationId))]))
      .orderBy(asc(packages.id))
      .for("share");
  }
  await lockOrganizationRow(tx, orgId);
  for (const auth of auths) await lockAuthClients(tx, orgId, auth.integrationId, auth.authKey);
  return tx
    .select({
      id: integrationOauthClients.id,
      integrationId: integrationOauthClients.integrationId,
      authKey: integrationOauthClients.authKey,
      allTeamSpaces: integrationOauthClients.allTeamSpaces,
      integrationHomeSpaceId: integrationHomeSql(integrationOauthClients.integrationId),
    })
    .from(integrationOauthClients)
    .where(where)
    .orderBy(asc(integrationOauthClients.id))
    .for("update");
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

/** The org default of the auth when the organization enforces it on every space, else `null`. */
async function enforcedOrgDefaultId(
  orgId: string,
  packageId: string,
  authKey: string,
  executor: DbOrTx,
): Promise<string | null> {
  const [row] = await executor
    .select({ id: integrationOauthClients.id })
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(orgId, packageId, authKey),
        eq(integrationOauthClients.defaultEnforced, true),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

function oauthClientEnforced(integrationId: string, authKey: string): ApiError {
  return conflict(
    "oauth_client_enforced",
    `The organization enforces its default OAuth client for '${integrationId}' auth '${authKey}': every space connects through it and none chooses another, and a new client must reach every team space.`,
  );
}

/**
 * Refuse a space's choice of a default, or a client registered short of every team space (no
 * connect could go through it), while the organization enforces its default.
 */
async function assertNoEnforcedDefault(
  executor: DbOrTx,
  orgId: string,
  integrationId: string,
  authKey: string,
): Promise<void> {
  if ((await enforcedOrgDefaultId(orgId, integrationId, authKey, executor)) !== null) {
    throw oauthClientEnforced(integrationId, authKey);
  }
}

/**
 * Refuse minting a connection through `clientRef` while the organization enforces another client:
 * the check a connect makes again when it completes, since its client was chosen when it started.
 */
export async function assertClientAllowedByEnforcement(
  org: OrgScope,
  integrationId: string,
  authKey: string,
  clientRef: string,
): Promise<void> {
  const enforced = await enforcedOrgDefaultId(org.orgId, integrationId, authKey, db);
  if (enforced !== null && enforced !== clientRef) {
    throw oauthClientEnforced(integrationId, authKey);
  }
}

/** An authorization server that did not answer: retryable, unlike a refusal of its metadata. */
export function authorizationServerUnreachable(packageId: string, authKey: string, reason: string) {
  return new ApiError({
    status: 503,
    code: "authorization_server_unreachable",
    title: "Authorization Server Unreachable",
    detail: `The authorization server of '${packageId}' auth '${authKey}' could not be reached: ${reason}`,
  });
}

type RegisteredServerColumns = Pick<
  IntegrationOAuthClientRow,
  "registeredIssuer" | "registeredTokenOrigin"
>;

/** What discovery (RFC 8414 / OIDC) answers of an authorization server. */
export type ServerMetadata = Awaited<ReturnType<typeof resolveOAuthEndpoints>>;

/** What a request may wait for the discovery of a server the manifest describes, probes included. */
const SERVER_DISCOVERY_DEADLINE_MS = 5_000;

/** The guarded fetch of one such discovery. */
export function serverDiscoveryFetch(): typeof fetch {
  return fetchWithin(egressFetchImpl(), AbortSignal.timeout(SERVER_DISCOVERY_DEADLINE_MS));
}

/** The server `manifest` declares for an auth; empty when a connection chooses it (AFPS §7.3). */
function declaredServer(manifest: IntegrationManifest, authKey: string): NamedServer {
  const auth = manifest.auths?.[authKey] as AfpsManifestAuth | undefined;
  if (!auth || isVariableTemplate(auth.issuer)) return {};
  return { issuer: auth.issuer, tokenEndpoint: auth.token_endpoint };
}

/**
 * The columns of the server credentials saved now are entered for: the {@link declaredServer}, its
 * token endpoint discovered from an issuer-only declaration, the save refused without one. None for
 * a system integration, whose manifest changes with the platform.
 */
async function serverEnteredFor(
  packageId: string,
  manifest: IntegrationManifest,
  authKey: string,
): Promise<RegisteredServerColumns | null> {
  const [pkg] = await db
    .select({ homeSpaceId: packages.homeSpaceId })
    .from(packages)
    .where(eq(packages.id, packageId))
    .limit(1);
  if (!pkg?.homeSpaceId) return null;
  const { issuer, tokenEndpoint: declared } = declaredServer(manifest, authKey);
  let tokenEndpoint = declared;
  if (tokenEndpoint === undefined) {
    if (issuer === undefined) return null;
    const discovered = await resolveOAuthEndpoints({ issuer, fetchImpl: serverDiscoveryFetch() });
    if (discovered.metadataUnreachable) {
      throw authorizationServerUnreachable(
        packageId,
        authKey,
        "its metadata (RFC 8414) did not answer, so the credentials were not saved; retry shortly",
      );
    }
    ({ tokenEndpoint } = discovered);
  }
  const server = clientServerOf({ issuer, tokenEndpoint });
  if (server === null) {
    throw invalidRequest(
      `The authorization server ${issuer} of '${packageId}' auth '${authKey}' publishes no token endpoint in its metadata (RFC 8414), so the credentials were not saved: declare the auth's token_endpoint in the integration's manifest.`,
    );
  }
  return { registeredIssuer: server.issuer, registeredTokenOrigin: server.tokenOrigin };
}

function recordedServer(row: RegisteredServerColumns): ClientServer | null {
  return row.registeredTokenOrigin === null
    ? null
    : { issuer: row.registeredIssuer, tokenOrigin: row.registeredTokenOrigin };
}

/**
 * Encode a client row's (method, ciphertext) pair together: `"none"` → no ciphertext; an undefined
 * secret → `null` (preserve); an empty secret otherwise → refused (the CHECK cannot see it).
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
    return { tokenEndpointAuthMethod: "none", clientSecretEncrypted: "" };
  }
  if (secret.length === 0) {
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

/** The access of an auto-provisioned client, and the default of a system integration's: every space. */
const WHOLE_ORGANIZATION: ReachAccess = { allTeamSpaces: true, spaceIds: [] };
/** The default access of an organization's integration's client: its integration's home alone. */
const HOME_ONLY: ReachAccess = { allTeamSpaces: false, spaceIds: [] };

/** Who registers a client and what it reaches ({@link insertClient}). */
interface ClientWriteOptions {
  governor: ClientGovernor;
  /** Absent: the integration's default ({@link HOME_ONLY}, {@link WHOLE_ORGANIZATION}). */
  access?: ReachAccess;
  /** The spaces the caller sees, among which its chosen spaces are; absent, none. */
  seen?: ReadonlySet<string>;
}

const NO_SPACE: ReadonlySet<string> = new Set();

/** A new client's credentials; `tokenEndpointAuthMethod: "none"` registers a public one. */
interface NewClientInput {
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  tokenEndpointAuthMethod?: string;
}

/**
 * Register a new custom OAuth2 client (N coexist), reaching `opts.access` beyond its integration's
 * home: by default that home alone, or every space for a system integration, which has none.
 */
export async function createIntegrationOAuthClient(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
  input: NewClientInput,
  opts: ClientWriteOptions,
): Promise<IntegrationOAuthClientWithSecret> {
  assertRedirectUriNotReserved(input.redirectUri, false);
  const manifest = await loadManifestOrThrow(scope, packageId);
  assertClientAuth(manifest, authKey);
  const server = await serverEnteredFor(packageId, manifest, authKey);
  return insertNewClient(scope.orgId, packageId, authKey, opts, input, server);
}

/**
 * Register the DCR machine client of `(packageId, authKey, issuer)`, one per auth and issuer
 * (`idx_ioc_one_auto`), reaching every space.
 */
export async function createAutoProvisionedClient(
  org: OrgScope,
  packageId: string,
  authKey: string,
  input: NewClientInput,
  issuer: string | null,
): Promise<IntegrationOAuthClientWithSecret> {
  assertRedirectUriNotReserved(input.redirectUri, true);
  assertClientAuth(await loadManifestOrThrow(org, packageId), authKey, true);
  const opts = { governor: SYSTEM_GOVERNOR, access: WHOLE_ORGANIZATION };
  const origin = { autoProvisioned: true as const, issuer };
  return insertNewClient(org.orgId, packageId, authKey, opts, input, origin);
}

/** Store a new client's credentials; `origin`: the server they belong to, and who registered them. */
async function insertNewClient(
  orgId: string,
  packageId: string,
  authKey: string,
  opts: ClientWriteOptions,
  input: NewClientInput,
  origin: RegisteredServerColumns | { autoProvisioned: true; issuer: string | null } | null,
): Promise<IntegrationOAuthClientWithSecret> {
  const clientAuth = encodeClientAuthForStorage(input)!;
  const row = await insertClient(orgId, packageId, authKey, opts, {
    clientId: input.clientId,
    clientSecretEncrypted: clientAuth.clientSecretEncrypted,
    tokenEndpointAuthMethod: clientAuth.tokenEndpointAuthMethod,
    redirectUri: input.redirectUri ?? null,
    ...origin,
  });
  return projectClient(row, db);
}

/**
 * Insert a client row and its chosen spaces, `opts.access` defaulting by its integration
 * ({@link HOME_ONLY}, {@link WHOLE_ORGANIZATION} for a system one). A manual client reaching every
 * space becomes the org default when the auth has none; an auto-provisioned one never does:
 * connect finds it by issuer. A manual client short of every team space is refused (409
 * `oauth_client_enforced`) while the organization enforces its default, which would mask it.
 */
async function insertClient(
  orgId: string,
  packageId: string,
  authKey: string,
  { governor, access: requested, seen = NO_SPACE }: ClientWriteOptions,
  values: Omit<
    typeof integrationOauthClients.$inferInsert,
    | "orgId"
    | "allTeamSpaces"
    | "integrationId"
    | "authKey"
    | "isDefault"
    | "createdAt"
    | "updatedAt"
  >,
): Promise<IntegrationOAuthClientRow> {
  const now = new Date();
  return db.transaction(async (tx) => {
    // Shared org row: the reach read below holds until commit.
    const home = await lockClientWriteScope(tx, orgId, packageId, authKey, "share");
    const access = checkedAccess(
      requested ?? (home === null ? WHOLE_ORGANIZATION : HOME_ONLY),
      home,
      await loadReachSpaces(orgId, tx),
      { seen, before: [] },
    );
    assertAccessChangeAllowed(governor, home, null, access);
    if (!values.autoProvisioned && !access.allTeamSpaces) {
      await assertNoEnforcedDefault(tx, orgId, packageId, authKey);
    }
    const makeOrgDefault =
      !values.autoProvisioned &&
      access.allTeamSpaces &&
      (await orgDefaultId(orgId, packageId, authKey, tx)) === null;
    const [row] = await tx
      .insert(integrationOauthClients)
      .values({
        ...values,
        orgId,
        allTeamSpaces: access.allTeamSpaces,
        integrationId: packageId,
        authKey,
        isDefault: makeOrgDefault,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("insertClient: insert returned no row");
    await writeChosenSpaces(tx, row.id, orgId, [], access.spaceIds);
    return row;
  });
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
 * `access` as stored, sorted and unique, its chosen spaces checked as a package's `space_ids` are
 * ({@link assertAccessSpaceIds}); the ones already stored (`before`) are not asked to be seen. A client of a system integration has no home to
 * reach: it must reach some space.
 */
function checkedAccess(
  access: ReachAccess,
  homeSpaceId: string | null,
  all: readonly ReachSpace[],
  { seen, before }: { seen: ReadonlySet<string>; before: readonly string[] },
): ReachAccess {
  assertAccessSpaceIds(access.spaceIds, {
    spaces: all,
    homeSpaceId,
    canName: (id) => seen.has(id),
    stored: before,
  });
  if (homeSpaceId === null && !access.allTeamSpaces && access.spaceIds.length === 0) {
    throw validationFailed([
      {
        field: "access",
        code: "reaches_no_space",
        message:
          "a client of a platform integration has no home space to reach: turn on all_team_spaces, or choose a team space",
      },
    ]);
  }
  return normalizeAccess(access);
}

/** Refuse (403) a reach change {@link accessChangeRefusal} refuses. */
function assertAccessChangeAllowed(
  governor: ClientGovernor,
  homeSpaceId: string | null,
  before: ReachAccess | null,
  after: ReachAccess,
): void {
  const refusal = accessChangeRefusal(governor, homeSpaceId, before, after);
  if (refusal !== null) throw forbidden(refusal);
}

/** Refuse (403) a write on `client` the caller does not hold ({@link clientActions}). */
function assertClientAction(
  client: GovernedClient,
  governor: ClientGovernor,
  action: ClientAction,
): void {
  if (clientActions(client, governor).includes(action)) return;
  throw forbidden(
    client.allTeamSpaces || client.autoProvisioned || client.integrationHomeSpaceId === null
      ? `OAuth client '${client.id}' is governed by the organization: only an organization administrator (org-integrations:configure) can ${action === "delete" ? "delete" : "change"} it`
      : `OAuth client '${client.id}' is governed by its integration's home space: integrations:configure there is required`,
  );
}

/**
 * Adopt a client the deployment ships (`SYSTEM_INTEGRATIONS`): a row naming it, with no credential,
 * reaching what {@link createIntegrationOAuthClient} would. An organization adopts it once.
 */
export async function adoptSystemIntegrationClient(
  scope: SpaceScope,
  packageId: string,
  authKey: string,
  systemClientRef: string,
  opts: ClientWriteOptions,
): Promise<IntegrationOAuthClientWithSecret> {
  assertClientAuth(await loadManifestOrThrow(scope, packageId), authKey);
  if (!resolveSystemClientForAuth(systemClientRef, packageId, authKey)) {
    throw invalidRequest(
      `The platform provides no OAuth client '${systemClientRef}' for '${packageId}' auth '${authKey}'`,
      "system_client_ref",
    );
  }
  const row = await insertClient(scope.orgId, packageId, authKey, opts, {
    systemClientRef,
    clientId: null,
    clientSecretEncrypted: "",
  }).catch((err: unknown) => {
    if (!isUniqueViolation(err, ADOPTION_INDEX)) throw err;
    throw conflict(
      "system_client_already_adopted",
      `The platform's OAuth client '${systemClientRef}' is already adopted by this organization for '${packageId}' auth '${authKey}'`,
    );
  });
  return projectClient(row, db);
}

/** The unique index that holds one adoption of a system client per organization. */
const ADOPTION_INDEX = "idx_ioc_one_adoption";

/**
 * Is the home of integration `packageId` a personal space the caller does not see (`seen`)? Its
 * clients are closed to `org-integrations:configure` (RBAC §3.6): an organization administrator
 * has no authority over a member's personal space. A system integration has no home.
 */
async function homeIsUnseenPersonalSpace(
  orgId: string,
  packageId: string,
  seen: ReadonlySet<string>,
): Promise<boolean> {
  const [home] = await db
    .select({ id: spaces.id })
    .from(packages)
    .innerJoin(spaces, eq(spaces.id, packages.homeSpaceId))
    .where(and(eq(packages.id, packageId), eq(spaces.orgId, orgId), isNotNull(spaces.ownerUserId)))
    .limit(1);
  return home !== undefined && !seen.has(home.id);
}

/**
 * {@link loadClientRow}, 404 as well when the client reaches none of the spaces the caller sees
 * (`seen`): a client the caller cannot see is answered as one that does not exist, never a 403.
 * An organization administrator sees every client, as the organization's list shows them, one
 * reaching no space included. A client of an integration homed in the personal space of another
 * member is no one's but its owner's to write, whatever it reaches (RBAC §3.6).
 */
async function loadVisibleClientRow(
  orgId: string,
  packageId: string,
  clientId: string,
  governor: ClientGovernor,
  seen: ReadonlySet<string>,
): Promise<IntegrationOAuthClientRow> {
  const row = await loadClientRow(orgId, packageId, clientId, db);
  const visible =
    !(await homeIsUnseenPersonalSpace(orgId, packageId, seen)) &&
    (governor.configuresOrg ||
      (seen.size > 0 && (await spacesClientsReach(db, [row.id], [...seen])).has(row.id)));
  if (!visible) throw notFound(`OAuth client '${clientId}' not found`);
  return row;
}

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
 * Update a custom client in place, by id; an absent field is unchanged, an omitted secret
 * preserves the stored pair unless a method is declared. Storing a pair records the server it was
 * entered for ({@link serverEnteredFor}); no other edit does. The governor is judged on the row
 * under its lock.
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
    tokenEndpointAuthMethod?: string;
  },
  governor: ClientGovernor,
  seen: ReadonlySet<string>,
): Promise<{
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
}> {
  // Only a manual client reaches an edit (auto-provisioned ones are refused below).
  assertRedirectUriNotReserved(input.redirectUri, false);
  const read = await loadVisibleClientRow(orgId, packageId, clientId, governor, seen);
  // Before the transaction, which must not wait on a server; an unreadable manifest names none.
  const savesCredentials =
    input.clientSecret !== undefined || input.tokenEndpointAuthMethod === "none";
  const connects = savesCredentials
    ? await readIntegrationManifestForConnect({ orgId }, packageId)
    : null;
  const server = connects?.ok
    ? await serverEnteredFor(packageId, connects.manifest, read.authKey)
    : null;
  return db.transaction(async (tx) => {
    const home = await lockClientWriteScope(tx, orgId, packageId, read.authKey, "share");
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
    assertClientAction({ ...existingRow, integrationHomeSpaceId: home }, governor, "edit");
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
              ...server,
            }
          : methodOnly !== undefined
            ? { tokenEndpointAuthMethod: methodOnly }
            : {}),
        ...(input.redirectUri !== undefined ? { redirectUri: input.redirectUri } : {}),
        updatedAt: new Date(),
      })
      .where(clientByIdFilter(orgId, packageId, clientId))
      .returning();
    return { previous, client: await projectClient(row!, tx) };
  });
}

/** An access change: the client before and after, and the spaces it entered and left. */
interface ClientAccessChange {
  previous: IntegrationOAuthClientWithSecret;
  client: IntegrationOAuthClientWithSecret;
  /** False when the access was already as asked: nothing was written. */
  changed: boolean;
  left: string[];
  entered: string[];
  /** Schedules disabled in the spaces it left. */
  disabledScheduleIds: string[];
}

/**
 * Replace a manual client's whole access: the team axis and the team spaces chosen one by one. With
 * the team axis off the body states what is kept, except the chosen spaces the caller cannot see
 * (`seen`): they stay; turning it on clears every chosen space. Reaching every space with no org
 * default makes it the default; the org default narrowed is refused (409 `default_client_in_use`)
 * while another client reaches every space. In each space it leaves, the connections it minted
 * stop serving ({@link leaveSpaces}).
 */
export async function setIntegrationOAuthClientAccess(
  orgId: string,
  packageId: string,
  clientId: string,
  requested: ReachAccess,
  governor: ClientGovernor,
  seen: ReadonlySet<string>,
): Promise<ClientAccessChange> {
  const read = await loadVisibleClientRow(orgId, packageId, clientId, governor, seen);
  return db.transaction(async (tx) => {
    // The org row orders this with space creation, which reads the team axis after it.
    const home = await lockClientWriteScope(tx, orgId, packageId, read.authKey, "no key update");
    const row = await loadClientRow(orgId, packageId, clientId, tx, "update");
    const previous = await projectClient(row, tx);
    if (row.autoProvisioned) {
      throw invalidRequest(
        `OAuth client '${clientId}' is auto-provisioned (DCR): it serves every space of the organization and its access does not change.`,
      );
    }
    const before = previous.access;
    const all = await loadReachSpaces(orgId, tx);
    const after = checkedAccess(
      keepUnnameable(before.spaceIds, requested, (id) => seen.has(id)),
      home,
      all,
      { seen, before: before.spaceIds },
    );
    assertAccessChangeAllowed(governor, home, before, after);
    if (sameAccess(before, after)) {
      return {
        previous,
        client: previous,
        changed: false,
        left: [],
        entered: [],
        disabledScheduleIds: [],
      };
    }
    const { left, entered } = reachDiff(
      before,
      after,
      all.filter((space) => space.id !== home),
    );
    // Before the chosen spaces' rows, which writing them key-shares; {@link leaveSpaces} relies on
    // it, and on the governance of each space left, where a pin write checks its targets. Dropping
    // the team axis also takes every team space's, where an organization pin or default write
    // checks its own.
    const axisOff = before.allTeamSpaces && !after.allTeamSpaces;
    const governed = axisOff ? all.filter((space) => space.kind === "team").map((s) => s.id) : [];
    await lockGovernanceOfMinted(
      tx,
      orgId,
      [row],
      [...new Set([...left, ...governed])].map((spaceId) => ({
        spaceId,
        integrationId: row.integrationId,
      })),
    );
    if (axisOff) {
      await assertNoOrgLevelNames(
        tx,
        { minted: mintedBy(orgId, [row.id]), orgId },
        `OAuth client '${row.id}' cannot stop reaching every team space: an organization pin or default names a connection it minted`,
      );
    }

    let isDefault = row.isDefault;
    if (row.isDefault && !after.allTeamSpaces) {
      await assertDefaultNotInUse(tx, orgId, packageId, row);
      isDefault = false;
    } else if (!row.isDefault && after.allTeamSpaces) {
      isDefault = (await orgDefaultId(orgId, packageId, row.authKey, tx)) === null;
    }

    const [updated] = await tx
      .update(integrationOauthClients)
      .set({
        allTeamSpaces: after.allTeamSpaces,
        isDefault,
        defaultEnforced: isDefault && row.defaultEnforced,
        updatedAt: new Date(),
      })
      .where(eq(integrationOauthClients.id, row.id))
      .returning();
    await writeChosenSpaces(tx, row.id, orgId, before.spaceIds, after.spaceIds);
    return {
      previous,
      client: await projectClient(updated!, tx),
      changed: true,
      left,
      entered,
      disabledScheduleIds: (await leaveSpaces(tx, orgId, [row], left)).disabledScheduleIds,
    };
  });
}

/** The manual clients of the auth reaching every space: those the org default can move to. */
async function fullReachClientIds(
  executor: DbOrTx,
  orgId: string,
  packageId: string,
  authKey: string,
): Promise<Set<string>> {
  const rows = await executor
    .select({
      id: integrationOauthClients.id,
      integrationId: integrationOauthClients.integrationId,
      authKey: integrationOauthClients.authKey,
      systemClientRef: integrationOauthClients.systemClientRef,
    })
    .from(integrationOauthClients)
    .where(
      and(
        orgAuthClients(orgId, packageId, authKey),
        eq(integrationOauthClients.autoProvisioned, false),
        eq(integrationOauthClients.allTeamSpaces, true),
      ),
    );
  // The org default cannot move to an adoption the deployment no longer provides (`requireUsableClient`).
  return new Set(
    rows
      .filter((row) => clientAvailable(row.systemClientRef, row.integrationId, row.authKey))
      .map((row) => row.id),
  );
}

/**
 * The org default is held while another manual client reaches every space: its deletion and any
 * narrowing answer 409 `default_client_in_use` until that one is made the default.
 */
function defaultInUse(
  client: { id: string; isDefault: boolean },
  fullReach: ReadonlySet<string>,
): boolean {
  return client.isDefault && [...fullReach].some((id) => id !== client.id);
}

/** Refuse (409 `default_client_in_use`) the deletion or narrowing of a held org default ({@link defaultInUse}). */
async function assertDefaultNotInUse(
  tx: Tx,
  orgId: string,
  packageId: string,
  row: IntegrationOAuthClientRow,
): Promise<void> {
  if (!defaultInUse(row, await fullReachClientIds(tx, orgId, packageId, row.authKey))) return;
  throw conflict(
    "default_client_in_use",
    `OAuth client '${row.id}' is the organization's default for '${packageId}' auth '${row.authKey}' and another client reaches every space: make that one the default first.`,
  );
}

/** A client as {@link leaveSpaces} and {@link clearChoicesNaming} name it. */
type ClientKey = { id: string; integrationId: string; authKey: string };

/**
 * `clients` stop reaching `spaceIds`, their reach already narrowed and the governance of the
 * member pins naming what they minted, and of `spaceIds` for their integrations, held
 * ({@link lockGovernanceOfMinted}: a pin write there checks its targets after): the choices of
 * those spaces naming them go, and the connections they minted stop serving there, nor their owners
 * ({@link connectionsLeavingWhereNamed}). An admin pin or org default there naming one refuses it;
 * their shares there are withdrawn and every schedule there naming one is disabled, the owner's
 * included ({@link forgetConnectionsInSpaces}). No statement grows with the clients, the
 * connections or the spaces.
 */
async function leaveSpaces(
  tx: Tx,
  orgId: string,
  clients: readonly ClientKey[],
  spaceIds: readonly string[],
): Promise<{ disabledScheduleIds: string[] }> {
  if (clients.length === 0 || spaceIds.length === 0) return { disabledScheduleIds: [] };
  const minted = mintedBy(
    orgId,
    clients.map((client) => client.id),
  );
  const mintedRows = await tx
    .select({ id: integrationConnections.id })
    .from(integrationConnections)
    .where(minted)
    .orderBy(asc(integrationConnections.id))
    .for("update");
  await clearChoicesNaming(tx, orgId, clients, spaceIds);
  if (mintedRows.length === 0) return { disabledScheduleIds: [] };
  const leaving = await connectionsLeavingWhereNamed(tx, minted, spaceIds);
  await assertUnpinnedWhereLeaving(
    tx,
    leaving,
    (spaceId) =>
      `This OAuth client cannot stop serving space '${spaceId}': a connection it minted is used there`,
  );
  await tx
    .delete(integrationConnectionShares)
    .where(
      and(
        inArray(
          integrationConnectionShares.connectionId,
          tx.select({ id: integrationConnections.id }).from(integrationConnections).where(minted),
        ),
        inIds(integrationConnectionShares.spaceId, spaceIds),
      ),
    );
  return {
    disabledScheduleIds: await forgetConnectionsInSpaces(
      tx,
      leaving,
      "connection_out_of_client_reach",
      "lost",
    ),
  };
}

/**
 * Drop the space choices naming one of `clients`: of `spaceIds` when given (they left them), else
 * of every space of the organization (they are deleted). One statement. A choice never names a
 * client that does not reach its space, so widening a client again brings none back.
 */
async function clearChoicesNaming(
  tx: Tx,
  orgId: string,
  clients: readonly ClientKey[],
  spaceIds?: readonly string[],
): Promise<void> {
  if (clients.length === 0) return;
  const rows = clients.map((client) => ({
    id: client.id,
    integration_id: client.integrationId,
    auth_key: client.authKey,
  }));
  // A row may name several of them, one per auth: every key it names one with goes at once.
  const namedKeys = sql`SELECT cl.auth_key FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
    AS cl(id text, integration_id text, auth_key text)
    WHERE cl.integration_id = ${spacePackages.packageId}
    AND ${spacePackages.oauthClientDefaults} ->> cl.auth_key = cl.id`;
  await tx
    .update(spacePackages)
    .set({
      oauthClientDefaults: sql`${spacePackages.oauthClientDefaults} - ARRAY(${namedKeys})`,
      updatedAt: new Date(),
    })
    .where(
      and(
        inIds(spacePackages.packageId, [...new Set(clients.map((client) => client.integrationId))]),
        spaceIds
          ? inIds(spacePackages.spaceId, spaceIds)
          : inArray(
              spacePackages.spaceId,
              tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId)),
            ),
        sql`EXISTS (${namedKeys})`,
      ),
    );
}

/** A connect-time client; its `clientRef` is pinned on the connection. */
export interface ResolvedConnectClient {
  clientId: string;
  /** Pre-registered redirect URI override, or null to use the platform default. */
  redirectUri: string | null;
  /** A per-server callback's tag, in the OAuth state so the callback refuses another path (mix-up). */
  redirectTag?: string;
  clientRef: string;
  registeredAt?: ClientServer;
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
 * Refuse a row's per-server redirect URI unless it is this flow's server's: a plain tag on an
 * auto-provisioned row, for the issuer the flow resolved; a `cimd/` tag on no row. Anything else
 * would carry a tag into a state requiring nothing (mix-up).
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

/** Project a manual client into the resolved shape. */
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
    ...(client.registeredAt ? { registeredAt: client.registeredAt } : {}),
  };
}

/**
 * The OAuth connect config of an initiate call (`ensureIntegrationOAuthClient`); for a classic auth
 * the endpoints stay `undefined` and the caller reads the manifest's.
 */
export interface ResolvedOAuthConnect {
  /** A classic auth's default in the space ({@link resolveSpaceDefault}); `null` when it has none. */
  spaceDefault: IntegrationOAuthClientWithSecret | null;
  /** The org's one machine client for an auto-provisioned auth (DCR). */
  provisionedClient: IntegrationOAuthClientWithSecret | null;
  /** Whether manual clients reach the space; absent for an auto-provisioned auth. */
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
  /** RFC 8707 resource indicator; always set for a remote source's authorization request. */
  resource?: string;
  /**
   * What the metadata of a remote source's server answered, checked: the authorize request reads
   * its scopes. Absent when a registered client's manifest names no `issuer`.
   */
  serverMetadata?: ServerMetadata;
}

/**
 * Which OAuth client a connect flow uses: the caller's choice, else the space's default. For an
 * auto-provisioned auth the machine client or metadata document. The `clientRef` is pinned.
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
  const picked = resolved.explicitChoice ?? resolved.spaceDefault ?? resolved.provisionedClient;
  if (picked) {
    // The server a per-server redirect URI may name: this flow's, when its client is provisioned.
    const flowIssuer = autoProvisioned ? resolved.authorizationServer?.issuer : undefined;
    return customConnectClient(picked, flowIssuer);
  }
  if (resolved.metadataDocumentClient) return resolved.metadataDocumentClient;
  // Clients reach the space, none designated: several, and no choice nor org default among them.
  if (resolved.spaceHasOwnClients) throw oauthClientDefaultMissing(integrationId, authKey);

  // `ensureIntegrationOAuthClient` throws when it provisions no client for an auto-provisioned auth.
  throw oauthClientNotRegistered(integrationId, authKey);
}

/** Several clients reach the space and none is its default: no choice, no org default. */
function oauthClientDefaultMissing(integrationId: string, authKey: string): ApiError {
  return conflict(
    "oauth_client_default_missing",
    `Several OAuth clients serve '${integrationId}' auth '${authKey}' here and none is the default: an administrator chooses one in the integration's settings.`,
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
 * this instance's metadata documents, then the connection's organization's client, by integration
 * and auth (where the connection serves is bounded by the client's reach, not by this read). The client's declaration wins over the manifest's. `null`: no such client here, an
 * adopted client no longer provided, or an unreadable ciphertext; a missing key id throws the 503.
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
      registeredIssuer: integrationOauthClients.registeredIssuer,
      registeredTokenOrigin: integrationOauthClients.registeredTokenOrigin,
    })
    .from(integrationOauthClients)
    .where(
      and(
        clientByIdFilter(clientScope.orgId, integrationId, clientRef),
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
  const registeredAt = recordedServer(row);
  const bound = (client: ResolvedOAuthClient): ResolvedOAuthClient => ({
    ...client,
    ...(row.issuer !== null ? { issuer: row.issuer } : {}),
    ...(registeredAt ? { registeredAt } : {}),
  });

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
        clientInOrg(orgId, clientRef),
        oauthError === null ? isNotNull(integrationOauthClients.lastRefreshError) : undefined,
      ),
    );
}

/**
 * A client that can connect an integration auth, as the UI lists it; never its secret. The public
 * wire client under its list handle (`client_ref`), its `access` as `PUT …/access` takes it, the
 * writes the caller may make on it, whether the adopted platform client is still provided, whether
 * the integration declares another server than its credentials', and the connections it minted.
 */
type IntegrationClientDescriptor = Omit<
  IntegrationOAuthClient,
  "id" | "integration_package_id" | "auth_key" | "updatedAt"
> & {
  client_ref: string;
  available: boolean;
  server_changed: boolean;
  auto_provisioned: boolean;
  connection_count: number;
};

/** An opaque, stable display fingerprint of a system client_id, which is a deployment secret. */
function fingerprintSystemClientId(clientId: string): string {
  const hex = new Bun.CryptoHasher("sha256").update(clientId).digest("hex");
  return `sys_${hex.slice(0, 16)}`;
}

/**
 * What a client list answers: the clients, the effective default (`inherited` when not the space's
 * own choice), what the space would resolve to without its choice (`automatic`, space lists only),
 * the org default and whether the organization enforces it.
 */
interface IntegrationClientList {
  clients: IntegrationClientDescriptor[];
  default: { client_ref: string; inherited: boolean } | null;
  automatic: { client_ref: string } | null;
  org_default_ref: string | null;
  /** The organization enforces its default: every space connects through it, whatever it chose. */
  default_enforced: boolean;
}

/**
 * The OAuth clients `scope` sees, secrets omitted, oldest-first; with `reconnect`, only those the
 * reconnect accepts: reaching every space it names, and {@link meetsReconnectTeamAxis}. `default`: on a space list the space's default
 * ({@link resolveSpaceDefault}), on an organization list the org default. Chosen spaces name only
 * the spaces among `spacesSeen`. Auto-provisioned clients are listed for deletion, never as the
 * default.
 */
export async function listIntegrationClients(
  scope: ClientListScope,
  packageId: string,
  authKey: string,
  governor: ClientGovernor,
  spacesSeen: ReadonlySet<string>,
  reconnect?: ReconnectClientNeeds,
): Promise<IntegrationClientList> {
  await assertListScope(scope, packageId, authKey);
  if (
    !isSpaceScope(scope) &&
    (await homeIsUnseenPersonalSpace(scope.orgId, packageId, spacesSeen))
  ) {
    throw notFound(`Integration '${packageId}' not found`);
  }
  const all = await loadScopeClients(scope, packageId, authKey, "all", db);
  const listed = reconnect
    ? (await clientsReachingEvery(all, reconnect.spaceIds)).filter((c) =>
        meetsReconnectTeamAxis(reconnect, c.access),
      )
    : all;
  const manual = all.filter((c) => !c.autoProvisioned);
  const orgDefault = manual.find((c) => c.isDefault) ?? null;
  const resolved = isSpaceScope(scope)
    ? resolveSpaceDefault(manual, await readSpaceChoice(scope, packageId, authKey, db))
    : orgDefault && { client: orgDefault, inherited: false };
  const automatic = isSpaceScope(scope) ? resolveSpaceDefault(manual, null) : null;
  const counts = await countMintedConnections(
    scope.orgId,
    listed.map((c) => c.id),
  );
  // Every client reaching every space reaches `scope` too, so `manual` holds them all.
  const fullReach = new Set(
    manual.filter((c) => c.access.allTeamSpaces && !c.systemClientUnavailable).map((c) => c.id),
  );
  // Only a recorded server is judged. An unreadable manifest declares none.
  const connects = listed.some((c) => c.registeredAt !== null)
    ? await readIntegrationManifestForConnect(scope, packageId)
    : null;
  const declared = connects?.ok ? declaredServer(connects.manifest, authKey) : {};
  const clients = listed.map((c) =>
    describeClient(
      c,
      clientActions(governedOf(c), governor),
      defaultInUse(c, fullReach),
      !servesClient(c.registeredAt, declared),
      counts.get(c.id) ?? 0,
      spacesSeen,
    ),
  );
  // A default the filter excludes is no choice for the reconnect it serves.
  const kept = (client: { id: string } | undefined) =>
    client && listed.some((c) => c.id === client.id) ? client : undefined;
  const keptDefault = resolved && kept(resolved.client) && resolved;
  const keptAutomatic = automatic && kept(automatic.client);
  return {
    clients,
    default: keptDefault
      ? { client_ref: keptDefault.client.id, inherited: keptDefault.inherited }
      : null,
    automatic: keptAutomatic ? { client_ref: keptAutomatic.id } : null,
    org_default_ref: orgDefault?.id ?? null,
    default_enforced: orgDefault?.defaultEnforced ?? false,
  };
}

/** Of `clients`, those reaching every space of `spaceIds`. */
async function clientsReachingEvery<C extends { id: string }>(
  clients: readonly C[],
  spaceIds: readonly string[],
): Promise<C[]> {
  if (clients.length === 0) return [];
  const among = [...new Set(spaceIds)];
  const reached = await spacesClientsReach(
    db,
    clients.map((c) => c.id),
    among,
  );
  return clients.filter((c) => (reached.get(c.id)?.length ?? 0) === among.length);
}

/**
 * The spaces among `spaceIds` holding a choice of their own for the auth, each with the client it
 * names: what an organization's client list answers as `overrides`.
 */
export async function listSpaceClientChoices(
  org: OrgScope,
  packageId: string,
  authKey: string,
  spaceIds: readonly string[],
): Promise<{ spaceId: string; clientRef: string }[]> {
  if (spaceIds.length === 0) return [];
  return db
    .select({ spaceId: spacePackages.spaceId, clientRef: integrationOauthClients.id })
    .from(spacePackages)
    .innerJoin(
      integrationOauthClients,
      and(
        orgAuthClients(org.orgId, packageId, authKey),
        sql`${integrationOauthClients.id}::text = ${spacePackages.oauthClientDefaults} ->> ${authKey}::text`,
      ),
    )
    .where(
      and(eq(spacePackages.packageId, packageId), inArray(spacePackages.spaceId, [...spaceIds])),
    );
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
    .where(mintedBy(orgId, clientIds))
    .groupBy(integrationConnections.clientRef);
  return new Map(rows.flatMap((r) => (r.clientRef ? [[r.clientRef, r.count] as const] : [])));
}

function describeClient(
  client: IntegrationOAuthClientWithSecret,
  allowedActions: ClientAction[],
  inUse: boolean,
  serverChanged: boolean,
  connectionCount: number,
  seen: ReadonlySet<string>,
): IntegrationClientDescriptor {
  const {
    id,
    integration_package_id: _package,
    auth_key: _auth,
    updatedAt: _updatedAt,
    ...wire
  } = toPublicClient(client, seen, allowedActions, inUse);
  return {
    client_ref: id,
    ...wire,
    available: !client.systemClientUnavailable,
    server_changed: serverChanged,
    auto_provisioned: client.autoProvisioned,
    connection_count: connectionCount,
  };
}

function unusableClient(clientRef: string, integrationId: string, authKey: string): ApiError {
  return invalidRequest(
    `OAuth client '${clientRef}' cannot be used for '${integrationId}' auth '${authKey}' here`,
    "client_ref",
  );
}

/**
 * The manual client `clientRef` names, when it can serve `scope` (a space reaches it; the
 * organization: it reaches every space). 400 when unknown or out of reach, 409 for an adopted
 * client no longer provided.
 */
export async function requireUsableClient(
  scope: ClientListScope,
  integrationId: string,
  authKey: string,
  clientRef: string,
  executor: DbOrTx,
): Promise<IntegrationOAuthClientWithSecret> {
  const reaching = await loadScopeClients(scope, integrationId, authKey, "selectable", executor);
  const chosen = reaching.find(
    (c) => c.id === clientRef && (isSpaceScope(scope) || c.access.allTeamSpaces),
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
 * The client a caller chose for one connect, validated as a default would be (400/409); while the
 * organization enforces its default, that client alone (409 `oauth_client_enforced`).
 */
export async function resolveClientChoice(
  scope: SpaceScope,
  integrationId: string,
  authKey: string,
  manifest: IntegrationManifest,
  auth: AfpsManifestAuth,
  clientRef: string,
): Promise<IntegrationOAuthClientWithSecret> {
  if (!isClientChoosable(manifest, auth)) {
    throw invalidRequest(
      `Auth '${authKey}' of '${integrationId}' has no administrator-registered OAuth client to choose`,
      "client_ref",
    );
  }
  const chosen = await requireUsableClient(scope, integrationId, authKey, clientRef, db);
  await assertClientAllowedByEnforcement(scope, integrationId, authKey, chosen.id);
  return chosen;
}

/**
 * Set a space's default: any client reaching it. `clientRef: null` drops the choice: the space then
 * resolves its default at read time ({@link resolveSpaceDefault}). A choice is refused (409
 * `oauth_client_enforced`) while the organization enforces its default; dropping one is not. The
 * client row is locked while the choice is written, so a concurrent delete cannot leave it dangling.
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
    if (clientRef !== null) {
      await assertNoEnforcedDefault(tx, scope.orgId, integrationId, authKey);
      const chosen = await requireUsableClient(scope, integrationId, authKey, clientRef, tx);
      const [locked] = await tx
        .select({ id: integrationOauthClients.id })
        .from(integrationOauthClients)
        .where(eq(integrationOauthClients.id, chosen.id))
        .for("share");
      if (!locked) throw unusableClient(clientRef, integrationId, authKey);
    }
    await updateSpacePackage(
      // An integration: no agent of anyone's.
      PLATFORM_WRITER,
      scope,
      integrationId,
      { oauthClientDefault: { authKey, clientId: clientRef } },
      { tx },
    );
  });
}

/**
 * Drop the own choice of each space of `spaceIds` for the auth, as that space's `client_ref: null`
 * does, in one transaction: a client writer's first three locks, then the placement rows in space
 * id order. Answers the spaces that held one; allowed while the organization enforces its default.
 */
export async function resetSpaceDefaultClients(
  org: OrgScope,
  integrationId: string,
  authKey: string,
  spaceIds: readonly string[],
  seen: ReadonlySet<string>,
): Promise<string[]> {
  await assertListScope(org, integrationId, authKey);
  if (await homeIsUnseenPersonalSpace(org.orgId, integrationId, seen)) {
    throw notFound(`Integration '${integrationId}' not found`);
  }
  return db.transaction(async (tx) => {
    await lockClientWriteScope(tx, org.orgId, integrationId, authKey, "share");
    const held = await tx
      .select({ spaceId: spacePackages.spaceId })
      .from(spacePackages)
      .where(
        and(
          placementRowsWhere(org.orgId, integrationId, spaceIds),
          sql`${spacePackages.oauthClientDefaults} ->> ${authKey}::text IS NOT NULL`,
        ),
      )
      .orderBy(spacePackages.spaceId)
      .for("update");
    const reset = held.map((row) => row.spaceId);
    if (reset.length === 0) return reset;
    await tx
      .update(spacePackages)
      .set({
        oauthClientDefaults: sql`${spacePackages.oauthClientDefaults} - ${authKey}::text`,
        updatedAt: new Date(),
      })
      .where(and(eq(spacePackages.packageId, integrationId), inIds(spacePackages.spaceId, reset)));
    return reset;
  });
}

/**
 * Flag a client reaching every space as the org default; the flag moves, it is never cleared, and
 * the enforcement moves with it.
 */
export async function setOrgDefaultIntegrationClient(
  org: OrgScope,
  integrationId: string,
  authKey: string,
  clientRef: string,
  seen: ReadonlySet<string>,
): Promise<void> {
  await assertListScope(org, integrationId, authKey);
  if (await homeIsUnseenPersonalSpace(org.orgId, integrationId, seen)) {
    throw notFound(`Integration '${integrationId}' not found`);
  }
  await db.transaction(async (tx) => {
    await lockClientWriteScope(tx, org.orgId, integrationId, authKey, "share");
    const chosen = await requireUsableClient(org, integrationId, authKey, clientRef, tx);
    const now = new Date();
    const defaultEnforced =
      (await enforcedOrgDefaultId(org.orgId, integrationId, authKey, tx)) !== null;
    // Clear the flag first so the partial unique never sees two.
    await tx
      .update(integrationOauthClients)
      .set({ isDefault: false, defaultEnforced: false, updatedAt: now })
      .where(
        and(
          orgAuthClients(org.orgId, integrationId, authKey),
          eq(integrationOauthClients.isDefault, true),
        ),
      );
    const flagged = await tx
      .update(integrationOauthClients)
      .set({ isDefault: true, defaultEnforced, updatedAt: now })
      .where(eq(integrationOauthClients.id, chosen.id))
      .returning({ id: integrationOauthClients.id });
    if (flagged.length === 0) throw unusableClient(clientRef, integrationId, authKey);
  });
}

/**
 * Enforce the org default of the auth on every space, or release it. Enforced, a connect in any
 * space uses it, no space chooses a default or a client for one connect, and no client short of
 * every team space is registered; the clients and choices the spaces hold are kept and apply again
 * once released, and the connections other clients minted are left as they are. 409
 * `oauth_client_default_missing` when the organization has no default.
 */
export async function setOrgDefaultClientEnforcement(
  org: OrgScope,
  integrationId: string,
  authKey: string,
  enforced: boolean,
  seen: ReadonlySet<string>,
): Promise<void> {
  await assertListScope(org, integrationId, authKey);
  if (await homeIsUnseenPersonalSpace(org.orgId, integrationId, seen)) {
    throw notFound(`Integration '${integrationId}' not found`);
  }
  await db.transaction(async (tx) => {
    await lockClientWriteScope(tx, org.orgId, integrationId, authKey, "share");
    const updated = await tx
      .update(integrationOauthClients)
      .set({ defaultEnforced: enforced, updatedAt: new Date() })
      .where(
        and(
          orgAuthClients(org.orgId, integrationId, authKey),
          eq(integrationOauthClients.isDefault, true),
        ),
      )
      .returning({ id: integrationOauthClients.id });
    if (updated.length === 0) {
      throw conflict(
        "oauth_client_default_missing",
        `The organization has no default OAuth client for '${integrationId}' auth '${authKey}' to enforce: register one first.`,
      );
    }
  });
}

/** What a deletion of a client reports. */
interface ClientDeletion {
  /** Every chosen space, for the audit trail. */
  client: IntegrationOAuthClientWithSecret;
  deletedConnections: number;
  disabledScheduleIds: string[];
}

/**
 * Delete one client, by id, with the connections it minted and the space choices naming it; a
 * pinned connection refuses it.
 */
export async function deleteIntegrationOAuthClient(
  orgId: string,
  packageId: string,
  clientId: string,
  governor: ClientGovernor,
  seen: ReadonlySet<string>,
): Promise<ClientDeletion> {
  const read = await loadVisibleClientRow(orgId, packageId, clientId, governor, seen);
  const deletion = await db.transaction(async (tx) => {
    const home = await lockClientWriteScope(tx, orgId, packageId, read.authKey, "share");
    const client = await loadClientRow(orgId, packageId, clientId, tx, "update");
    assertClientAction({ ...client, integrationHomeSpaceId: home }, governor, "delete");
    await assertDefaultNotInUse(tx, orgId, packageId, client);
    const minted = mintedBy(orgId, [clientId]);
    const mintedBefore = await tx
      .select({ id: integrationConnections.id, userId: integrationConnections.userId })
      .from(integrationConnections)
      .where(minted);
    const schedulesByPin = await schedulesByPinNaming(
      tx,
      mintedBefore.map((c) => c.id),
      mintedBefore.flatMap((c) => (c.userId ? [c.userId] : [])),
    );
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
    // Projected first: its chosen spaces go with it.
    const projected = await projectClient(client, tx);
    await tx.delete(integrationOauthClients).where(eq(integrationOauthClients.id, client.id));
    await clearChoicesNaming(tx, orgId, [client]);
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
      client: projected,
      deletedConnections: deletedConns.length,
      disabledScheduleIds,
    };
  });
  await settleToolReviews({ orgId, packageId });
  return deletion;
}

/** The audited view of a client: never the secret, only whether one is stored. */
export function auditedClient(client: IntegrationOAuthClientWithSecret) {
  return {
    clientId: publicClientId(client),
    systemClientRef: client.system_client_ref,
    tokenEndpointAuthMethod: client.token_endpoint_auth_method,
    redirectUri: client.redirect_uri,
    hasClientSecret: client.has_client_secret,
    registeredIssuer: client.registeredAt?.issuer ?? null,
    registeredTokenOrigin: client.registeredAt?.tokenOrigin ?? null,
  };
}

/**
 * Record what an integration's home move did to its clients ({@link moveClientsWithHome}): each
 * client's access change, under the integration's new home, leaving the previous home or entering
 * the new one when it did ({@link recordReachChange}). A personal previous home is named by its
 * owner, as the move's own event names it (RBAC §3.6); only its own `space_left` carries its id.
 * The schedules disabled are the move's own event's.
 */
export async function recordClientsFollowingHome(
  c: Context<AppEnv>,
  move: Pick<ClientsFollowingHome, "from" | "to" | "fromOwnerUserId">,
  changes: readonly ClientFollowingHome[],
): Promise<void> {
  for (const change of changes) {
    await recordReachChange(c, homeMoveReachChange(move, change, "package_home_moved"));
  }
}

/**
 * The reach change of one client following its integration's home `move`, under the new home. The
 * previous home is named by its owner when personal (RBAC §3.6), not at all when the sweeper
 * deletes it.
 */
function homeMoveReachChange(
  move: Pick<ClientsFollowingHome, "from" | "to" | "fromOwnerUserId">,
  { client, before, after, left, entered }: ClientFollowingHome,
  reason: "package_home_moved" | "personal_space_swept",
): Parameters<typeof recordReachChange>[1] {
  const personal = move.fromOwnerUserId !== null;
  // camelCase audit keys: carve-out 4m (`docs/CASING_CONVENTIONS.md`).
  const previousHome =
    move.from === null
      ? {}
      : personal
        ? { integrationHomeSpaceId: null, integrationHomeOwnerUserId: move.fromOwnerUserId }
        : { integrationHomeSpaceId: move.from };
  return {
    prefix: "integration.oauth_client",
    resourceType: "integration",
    resourceId: `${client.integrationId}#${client.authKey}#${client.id}`,
    homeSpaceId: move.to,
    before: { ...before, ...previousHome },
    after: { ...after, integrationHomeSpaceId: move.to, reason },
    left: personal ? [] : left,
    unnamedLeft: personal ? left : [],
    entered,
    disabledScheduleIds: [],
  };
}
