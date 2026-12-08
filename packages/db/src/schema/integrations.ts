// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS integration storage tables.
 *
 * The integration credential model is keyed per-auth:
 *
 *   - One integration manifest can declare 1..N auths
 *     (`auths.{key}` — proposal §4.1.1), each independently connected
 *     by the user. Status (`needsReconnection`, `expiresAt`,
 *     `scopesGranted`) is per-auth, not per-integration.
 *
 *   - Each (integration, auth) pair can hold multiple accounts (e.g.
 *     two Google accounts on the same Gmail integration). The
 *     `accountId` discriminator is extracted at connection time via
 *     the manifest's AFPS `auths.{key}.identity_claims` JSONPath
 *     map (§7.4) — the connect layer renders it into the row's
 *     `identityClaims` JSONB and `accountId` discriminator.
 *
 *   - A connection belongs to an organization: a member's session row is
 *     org-scoped; a delegated, space-confined or end-user row, and a row of a
 *     default-space adoption that the upgrade script `0069` merged, is scoped to
 *     its space (docs/architecture/SPACES.md, "Connections"). Every row serves
 *     only where its minting client reaches
 *     (`apps/api/src/services/connection-reach.ts`). The owner is either a
 *     dashboard user (`userId`) or a headless end-user (`endUserId`), enforced
 *     by a check constraint.
 *
 * The runtime spawn flow hits this table once per declared
 * auth at integration boot, decrypts with the v1 credential envelope, and
 * feeds `resolveIntegrationCredentials`
 * (packages/connect/integration-credentials.ts).
 */

import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  uuid,
  index,
  uniqueIndex,
  jsonb,
  check,
  foreignKey,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { CREDENTIAL_DEATH_CAUSES, type CredentialDeathCause } from "@appstrate/core/sidecar-types";
import { user } from "./auth.ts";
import { organizations } from "./organizations.ts";
import { spaces, endUsers } from "./spaces.ts";
import { packages } from "./packages.ts";

export const integrationConnections = pgTable(
  "integration_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** FK to the installed integration package (`packages.id`). */
    integrationId: text("integration_package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    /** Auth key as declared in `manifest.auths.{key}` (e.g. `"primary"`, `"github"`). */
    authKey: text("auth_key").notNull(),
    /** Discriminator for multi-account-per-auth (e.g. `sub` claim, email). */
    accountId: text("account_id").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * NULL = org scope (a member's session row); else the only space this row serves (a
     * delegated, space-confined, end-user or merged-adoption row). Either way bounded by its
     * minting client's reach.
     */
    spaceId: text("space_id").references(() => spaces.id, { onDelete: "cascade" }),
    /** Org scope only: the space it was connected from, in the row's own org (composite FK below). */
    originSpaceId: text("origin_space_id"),
    /** Owner: dashboard user XOR headless end-user (constraint below). */
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    endUserId: text("end_user_id").references(() => endUsers.id, { onDelete: "cascade" }),
    /** v1 envelope ciphertext (AES-GCM, keyring-encrypted). */
    credentialsEncrypted: text("credentials_encrypted").notNull(),
    /** Identity claims extracted via the AFPS `auths.{key}.identity_claims` map (§7.4) — `sub`, `email`, … */
    identityClaims: jsonb("identity_claims"),
    /** Connection variables (AFPS §7.12), plaintext; NULL ⟺ none declared. */
    variables: jsonb("variables").$type<Record<string, string>>(),
    /** Granted OAuth scopes — surfaced in the UI for re-consent prompts. */
    scopesGranted: text("scopes_granted")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Scopes a server asked for (RFC 6750 `insufficient_scope`) that `scopes_granted` does not hold:
     * the step-up demand the dashboard offers to grant. Bounded, valid scope tokens only; cleared
     * by the credential write that grants them (`persistCredentialBundle`).
     */
    requestedScopes: text("requested_scopes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    needsReconnection: boolean("needs_reconnection").notNull().default(false),
    // Why and when the credential died, written in the same UPDATE that flips `needs_reconnection`
    // and nulled by every clear. NULL on a flagged row = died before they were recorded.
    needsReconnectionCause: text("needs_reconnection_cause").$type<CredentialDeathCause>(),
    needsReconnectionAt: timestamp("needs_reconnection_at", { withTimezone: true }),
    // Which OAuth client minted this connection: the `integration_oauth_clients.id`
    // of a space or org client (one that adopted a system client included), or
    // the URL of this instance's Client ID Metadata Document (its `client_id`, no
    // row: apps/api `lib/integration-client-metadata.ts`). Pinned so token refresh
    // resolves the SAME client credentials that minted the tokens.
    //
    // INVARIANT: NULL ⟺ a non-oauth2 auth (api_key / login_secret), which has no
    // OAuth client. Every oauth2 connection carries a non-null client_ref (set
    // by OAuth2Strategy on every connect/reconnect). Enforced at the service
    // layer — a cross-table CHECK on the auth type is not expressible in SQL.
    clientRef: text("client_ref"),
    /** RFC 8707 `resource` of the token, resent on refresh (AFPS §8.6); NULL ⟺ none. */
    oauthResource: text("oauth_resource"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Consecutive token-refresh failures classified as *transient* (network /
    // 5xx / parse — NOT `invalid_grant`, which flips `needsReconnection`
    // immediately). A transient failure on a still-valid token is a no-op for
    // the connection's usability (cached token keeps working), but a token that
    // is expired AND has failed refresh repeatedly is effectively dead while
    // looking healthy. This counter, gated on `expiresAt < now() - grace`,
    // escalates such a connection to `needsReconnection` so the preflight
    // resolver catches it with an actionable cause instead of every run dying
    // opaquely at integration boot. Also counts upstream 401s on an auth that
    // cannot refresh (no expiry gate) as a streak: on a non-OAuth2 connection
    // any successful upstream call through the credential resets it
    // (`clearUpstreamRejections`); an OAuth2 count is not reset by one. Reset
    // to 0 on any successful credential write (`persistCredentialBundle`).
    refreshFailureCount: integer("refresh_failure_count").notNull().default(0),
    // When the background refresh sweep last visited the row, or a credential was last written
    // (`persistCredentialBundle`). NULL = never visited, so due. The sweep's due predicate reads it:
    // one visit per row per day.
    refreshCheckedAt: timestamp("refresh_checked_at", { withTimezone: true }),
    // NOTE — there is deliberately no `last_refresh_failure_at` here, and the
    // same note sits on the `model_provider_credentials` twin. There was one,
    // written beside `refresh_failure_count` on every transient refresh failure
    // and read by nothing: no route, no DTO, no OpenAPI field, no module
    // consumer, no predicate. Its only readers were the integration tests
    // asserting the write happened. `refresh_failure_count` is the column that
    // drives the reconnect escalation; the timestamp was never part of that
    // predicate. Dropped by `0045_drop_integration_refresh_failure_timestamp`.
    // If "when did refresh last fail" is ever needed, build the reader first —
    // a column with no reader is not telemetry, it is write amplification.
    // User-facing display name, set at creation: the extracted identity
    // (email/login) when available, else "Connexion N" (N = 1 + the highest
    // "Connexion <n>" of the owner in the same scope and integration), suffixed
    // " (n)" when taken. Stable for the row's lifetime; user-editable. The UI
    // shows it verbatim — a single source of truth, no render-time fallback
    // gymnastics. Never empty and unique per owner (`idx_integration_conn_owner_label`);
    // the resolver disambiguates a bound set holding two owners' equal labels.
    label: text("label").notNull(),
    /** Shared with every current and future team space, while the owner administers the org. */
    allTeamSpaces: boolean("all_team_spaces").notNull().default(false),
    // Read only by scripts/migration/0044 and the `0044` entry of
    // `PENDING_DATA_SCRIPTS` (apps/api/src/lib/boot-guards/pending-data-scripts.ts); no code writes
    // it. Dropped with its CHECKs and that entry in the next release. Shares live in
    // `integration_connection_shares`.
    sharedSpaceIds: text("shared_space_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // SET NULL on `origin_space_id` alone: migration 0089 writes `ON DELETE SET NULL
    // ("origin_space_id")`, which drizzle cannot express. Never let drizzle regenerate this FK
    // without that column list: a plain composite SET NULL would null `org_id` (NOT NULL) and fail.
    foreignKey({
      name: "integration_connections_origin_space_org_fk",
      columns: [table.originSpaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("set null"),
    // No uniqueness on (packageId, authKey, accountId, space, owner): an
    // actor may hold multiple connections on the same integration auth
    // (even pointing at the same upstream account — it's their call to
    // keep duplicates or clean up). Reconnect / upgrade flows target a
    // specific row via its `id` (threaded through the OAuth state).
    // Its leftmost prefix (integrationId) also serves package-only scans and
    // the package FK cascade.
    index("idx_integration_conn_lookup").on(table.integrationId, table.spaceId, table.authKey),
    // Reach of one space: its org's rows for (integration, auth).
    index("idx_integration_conn_org").on(table.orgId, table.integrationId, table.authKey),
    // FK cascade / set null on space delete.
    index("idx_integration_conn_space")
      .on(table.spaceId)
      .where(sql`${table.spaceId} IS NOT NULL`),
    // The background refresh sweep's due scan: OAuth2 (`client_ref` set) rows still refreshable.
    index("idx_integration_conn_refresh_due")
      .on(table.expiresAt)
      .where(
        sql`${table.clientRef} IS NOT NULL AND NOT ${table.needsReconnection} AND ${table.expiresAt} IS NOT NULL`,
      ),
    index("idx_integration_conn_origin")
      .on(table.originSpaceId)
      .where(sql`${table.originSpaceId} IS NOT NULL`),
    index("idx_integration_conn_user")
      .on(table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
    index("idx_integration_conn_end_user")
      .on(table.endUserId)
      .where(sql`${table.endUserId} IS NOT NULL`),
    // Referenced target of the shares' composite FK, which keeps a share in its connection's org.
    uniqueIndex("uq_integration_conn_id_org_id").on(table.id, table.orgId),
    // `coalesce` stands in for NULLS NOT DISTINCT (drizzle cannot express it).
    uniqueIndex("idx_integration_conn_owner_label").on(
      table.orgId,
      sql`coalesce(${table.spaceId}, '')`,
      table.integrationId,
      sql`coalesce(${table.userId}, ${table.endUserId})`,
      table.label,
    ),
    check(
      "integration_conn_exactly_one_owner",
      sql`(user_id IS NOT NULL AND end_user_id IS NULL) OR (user_id IS NULL AND end_user_id IS NOT NULL)`,
    ),
    // Only a member shares: an end user's connection serves that end user's runs, so it never
    // enters an admin pin or an org default, and its `end_user_id` cascade strands no id in
    // either (`assertConnectionShareable` refuses the share with 409 first).
    check(
      "integration_connections_end_user_not_shared",
      sql`cardinality(shared_space_ids) = 0 OR user_id IS NOT NULL`,
    ),
    check(
      "integration_connections_end_user_is_space",
      sql`end_user_id IS NULL OR space_id IS NOT NULL`,
    ),
    check(
      "integration_connections_origin_is_org",
      sql`origin_space_id IS NULL OR space_id IS NULL`,
    ),
    check(
      "integration_connections_all_team_spaces_org_scoped_user",
      sql`NOT all_team_spaces OR (user_id IS NOT NULL AND space_id IS NULL)`,
    ),
    // A space-scoped row is shared with its own space or nowhere.
    check(
      "integration_connections_space_shares_own",
      sql`space_id IS NULL OR shared_space_ids <@ ARRAY[space_id]`,
    ),
    // AFPS §7.2 (audit 03c §D-4): manifest auth keys MUST match
    // `^[a-z][a-z0-9_]*$`. The DB mirrors the manifest-side validation
    // already enforced by `@afps-spec/schema` so the wire and the row
    // never disagree (an attacker-crafted INSERT bypassing the API still
    // hits the same gate).
    check("integration_connections_auth_key_valid", sql`"auth_key" ~ '^[a-z][a-z0-9_]*$'`),
    // `connectionLabelProblem` + `CONNECTION_LABEL_MAX` (apps/api/src/lib/connection-label.ts):
    // not empty, no edge `trim()` whitespace, no control, invisible or bidi code point, ≤ 80 UTF-16
    // units. Pinned to the TS rule by `apps/api/test/unit/lib/connection-label-check.test.ts`.
    check(
      "integration_connections_label_normalized",
      sql`label <> '' AND label !~ '^[ \\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]|[ \\u00A0\\u1680\\u2000-\\u200A\\u202F\\u205F\\u3000]$' AND label !~ '[\\u0001-\\u001F\\u007F-\\u009F\\u00AD\\u115F\\u1160\\u17B4\\u17B5\\u180E\\u200B-\\u200F\\u2028\\u2029\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFEFF\\uFFA0\\U000E0000-\\U000E007F]' AND char_length(label) + regexp_count(label, '[\\U00010000-\\U0010FFFF]') <= 80`,
    ),
    check(
      "integration_connections_needs_reconnection_cause_valid",
      sql`needs_reconnection_cause IS NULL OR needs_reconnection_cause IN (${sql.raw(CREDENTIAL_DEATH_CAUSES.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "integration_connections_needs_reconnection_record",
      sql`needs_reconnection OR (needs_reconnection_cause IS NULL AND needs_reconnection_at IS NULL)`,
    ),
  ],
);

/**
 * One row per (connection, space) the owner shared it into: any actor of that space may bind it by
 * an explicit pick (member pin, launch override, admin pin, org default); the resolver's fallback
 * never binds a share. Deleting the space or the connection takes the share with it. `org_id` is the
 * connection's org, and both FKs are composite on it, so a share never names a space of another org.
 *
 * Two triggers of migration 0091, which drizzle cannot express, hold two rules as
 * `check_violation`s: an end user's connection is never shared (`ics_end_user_not_shared`), and a
 * space-scoped row is shared only into its own space (`ics_space_shares_own`).
 * `ics_share_invariants` judges a share written here, `ics_connection_keeps_shares` a connection
 * that changes owner or space while it holds shares. Who added a share is in the audit trail
 * (`integration.connection.share_added`), not on the row.
 */
export const integrationConnectionShares = pgTable(
  "integration_connection_shares",
  {
    connectionId: uuid("connection_id").notNull(),
    spaceId: text("space_id").notNull(),
    /** The connection's org, and so the space's: both composite FKs below pin it. */
    orgId: uuid("org_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      name: "integration_connection_shares_pk",
      columns: [table.connectionId, table.spaceId],
    }),
    index("idx_ics_space").on(table.spaceId),
    foreignKey({
      name: "ics_connection_org_fk",
      columns: [table.connectionId, table.orgId],
      foreignColumns: [integrationConnections.id, integrationConnections.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "ics_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
  ],
);

/**
 * OAuth2 clients of integration auths. A client belongs to one space, its HOME
 * (`home_space_id`, in the client's org: composite FK), and REACHES the spaces of
 * its org on two axes: `all_personal_spaces` and the team spaces,
 * every one (`all_team_spaces`) or those chosen in `integration_oauth_client_spaces`.
 * The one reach rule is `clientReachesSpaceSql` (apps/api `services/oauth-client-reach.ts`).
 * A row either holds its own credentials (BYO-app) or ADOPTS a client the deployment
 * ships (`system_client_ref`), in which case it holds none. `is_default` flags the
 * ORG default, at most one per `(org, integration, auth)` and only on a client that
 * reaches every space; a space's own choice lives in `space_packages.oauth_client_defaults`.
 */
export const integrationOauthClients = pgTable(
  "integration_oauth_clients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The space the client belongs to (composite FK below keeps it in the client's org). */
    homeSpaceId: text("home_space_id").notNull(),
    /** Every personal space of the org, current and future. */
    allPersonalSpaces: boolean("all_personal_spaces").notNull(),
    /** Every team space of the org, current and future; otherwise the chosen ones only. */
    allTeamSpaces: boolean("all_team_spaces").notNull(),
    integrationId: text("integration_package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    authKey: text("auth_key").notNull(),
    /**
     * The id of the deployment's client this row adopts (`SYSTEM_INTEGRATIONS`,
     * apps/api `services/integration-client-registry.ts`), or NULL for a row
     * holding its own credentials. No foreign key: the registry is the env. An id
     * the env no longer declares leaves the row unusable (no connect, no refresh)
     * until it is deleted or the entry comes back.
     */
    systemClientRef: text("system_client_ref"),
    /** The client id registered at the provider; NULL on an adopting row, which has none of its own. */
    clientId: text("client_id"),
    /**
     * v1 envelope ciphertext over `{ client_secret: "..." }`, or the empty
     * string for a public client.
     *
     * Empty means empty — a public client's row carries NO ciphertext, so
     * "does this client have a secret" is a column read rather than a
     * decryption, and `ioc_public_iff_no_secret` holds that biconditional. The
     * emptiness is never re-derived by decrypting: inferring "public" from a
     * secret that opens to `""` is what put `client_secret=` (present but
     * empty) on the wire, which providers such as Dropbox reject.
     */
    clientSecretEncrypted: text("client_secret_encrypted").notNull(),
    /**
     * Client-authentication method for THIS registered client, overriding the
     * manifest's `auths.{key}.token_endpoint_auth_method`.
     *
     * `NULL` means "not declared — use the manifest's value", which is both
     * the pre-existing behaviour and the default for a confidential client.
     * `'none'` is how an admin declares a PUBLIC client: the app is registered
     * at the provider without a secret and authenticates by `client_id` alone
     * (RFC 6749 §3.2.1 / RFC 7591 §2).
     *
     * A column and not a derivation: "public client" used to be inferred from
     * an empty secret, an inference asserted in three comments and enforced
     * nowhere. It sent `client_secret=` (present but empty) to providers that
     * reject it — Dropbox answered `invalid_client` while Airtable tolerated
     * the equivalent empty Basic header, so the same misconfiguration silently
     * worked for one integration and hard-failed for another. The admin's
     * intent is now stored, not guessed.
     *
     * Widened beyond a boolean deliberately: `NULL` distinguishes "undeclared"
     * from "declared confidential", and the three-value shape can carry a
     * per-client Basic-vs-POST difference that a boolean could not express.
     */
    tokenEndpointAuthMethod: text("token_endpoint_auth_method"),
    /** Optional pre-registered redirect URI; falls back to the platform default at connect time. */
    redirectUri: text("redirect_uri"),
    isDefault: boolean("is_default").notNull().default(false),
    // Provenance: `true` for a client minted automatically via DCR/CIMD at
    // connect time (remote MCP public client), `false` for an admin-registered
    // (BYO-app) client. Multi-custom registration is an oauth2-classic feature;
    // an auto-provisioned auth keeps ONE machine client per org and issuer, enforced
    // by the partial unique `idx_ioc_one_auto` (DCR find-or-create idempotence); it
    // reaches every space (`ioc_auto_reaches_all`).
    autoProvisioned: boolean("auto_provisioned").notNull().default(false),
    // Server an auto-provisioned client is registered at and bound to (AFPS §7.3, RFC 9700 §4.4).
    issuer: text("issuer"),
    /**
     * The RFC 6749 §5.2 `error` of the last refresh refused because of this client or its request,
     * cleared by the next successful refresh.
     */
    lastRefreshError: text("last_refresh_error"),
    lastRefreshErrorAt: timestamp("last_refresh_error_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // SET NULL never: a home is moved (re-homed) or the client deleted before its space goes.
    foreignKey({
      name: "ioc_home_space_org_fk",
      columns: [table.homeSpaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("restrict"),
    // Referenced target of the chosen spaces' composite FK, which keeps them in the client's org.
    uniqueIndex("uq_ioc_id_org_id").on(table.id, table.orgId),
    // One org default per (org, integration, auth).
    uniqueIndex("idx_ioc_one_org_default")
      .on(table.orgId, table.integrationId, table.authKey)
      .where(sql`${table.isDefault}`),
    // At most one auto-provisioned (DCR/CIMD) client per (org, integration, auth, issuer),
    // leaving classic custom clients free to be N. `coalesce` stands in for NULLS NOT
    // DISTINCT (drizzle cannot express it); `ioc_issuer_is_auto` keeps `''` out.
    uniqueIndex("idx_ioc_one_auto")
      .on(table.orgId, table.integrationId, table.authKey, sql`coalesce(${table.issuer}, '')`)
      .where(sql`${table.autoProvisioned}`),
    // The default every space inherits reaches every space.
    check(
      "ioc_default_reaches_all",
      sql`NOT ${table.isDefault} OR (${table.allPersonalSpaces} AND ${table.allTeamSpaces})`,
    ),
    // A machine client serves the whole organization; its reach is not edited.
    check(
      "ioc_auto_reaches_all",
      sql`NOT ${table.autoProvisioned} OR (${table.allPersonalSpaces} AND ${table.allTeamSpaces})`,
    ),
    // The refresh error and its date are written and cleared together.
    check(
      "ioc_refresh_error_dated",
      sql`(${table.lastRefreshError} IS NULL) = (${table.lastRefreshErrorAt} IS NULL)`,
    ),
    // Values are the three methods `@appstrate/connect` implements.
    check(
      "ioc_auth_method_values",
      sql`${table.tokenEndpointAuthMethod} IS NULL OR ${table.tokenEndpointAuthMethod} IN ('client_secret_post', 'client_secret_basic', 'none')`,
    ),
    // Public client IFF no stored ciphertext — the state this column exists to
    // make unrepresentable: a row cannot claim to be public while
    // holding a secret, nor name a secret-based method while holding none.
    //
    // What it does NOT guarantee is anything about the PLAINTEXT: the check is
    // over `client_secret_encrypted <> ''`, and Postgres cannot see through
    // ciphertext. So "declares no method and stores a ciphertext" is accepted
    // whatever that ciphertext decrypts to. The write path closes that gap
    // instead — `encodeClientAuthForStorage` refuses an empty secret unless it
    // comes with an explicit `'none'`, which is stored as no ciphertext at all.
    check(
      "ioc_public_iff_no_secret",
      sql`${table.systemClientRef} IS NOT NULL OR (${table.tokenEndpointAuthMethod} = 'none' AND ${table.clientSecretEncrypted} = '') OR (${table.tokenEndpointAuthMethod} IS DISTINCT FROM 'none' AND ${table.clientSecretEncrypted} <> '')`,
    ),
    // An adopting row carries nothing of its own; any other row carries a client id.
    check(
      "ioc_system_xor_own",
      sql`(${table.systemClientRef} IS NULL AND ${table.clientId} IS NOT NULL AND ${table.clientId} <> '') OR (${table.systemClientRef} IS NOT NULL AND ${table.clientId} IS NULL AND ${table.clientSecretEncrypted} = '' AND ${table.tokenEndpointAuthMethod} IS NULL AND ${table.redirectUri} IS NULL AND NOT ${table.autoProvisioned})`,
    ),
    // A space adopts a given system client once.
    uniqueIndex("idx_ioc_one_adoption")
      .on(table.orgId, table.homeSpaceId, table.integrationId, table.authKey, table.systemClientRef)
      .where(sql`${table.systemClientRef} IS NOT NULL`),
    check(
      "ioc_issuer_is_auto",
      sql`${table.issuer} IS NULL OR (${table.autoProvisioned} AND ${table.issuer} <> '')`,
    ),
    index("idx_integration_oauth_clients_package").on(table.integrationId),
    // A space's own clients for an (integration, auth); also the home FK's referencing side.
    index("idx_integration_oauth_clients_lookup").on(
      table.homeSpaceId,
      table.integrationId,
      table.authKey,
    ),
    index("idx_integration_oauth_clients_org_lookup").on(
      table.orgId,
      table.integrationId,
      table.authKey,
    ),
  ],
);

/**
 * One row per team space an OAuth client was chosen for, beside its home: the client serves it
 * (`clientReachesSpaceSql`). Never a personal space, never the home (the service checks both under
 * the client's row lock). Both FKs are composite on `org_id`, so a chosen space is of the client's
 * org; deleting the space or the client takes the row with it.
 */
export const integrationOauthClientSpaces = pgTable(
  "integration_oauth_client_spaces",
  {
    clientId: uuid("client_id").notNull(),
    spaceId: text("space_id").notNull(),
    /** The client's org, and so the space's: both composite FKs below pin it. */
    orgId: uuid("org_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      name: "integration_oauth_client_spaces_pk",
      columns: [table.clientId, table.spaceId],
    }),
    index("idx_iocs_space").on(table.spaceId),
    foreignKey({
      name: "iocs_client_org_fk",
      columns: [table.clientId, table.orgId],
      foreignColumns: [integrationOauthClients.id, integrationOauthClients.orgId],
    }).onDelete("cascade"),
    foreignKey({
      name: "iocs_space_org_fk",
      columns: [table.spaceId, table.orgId],
      foreignColumns: [spaces.id, spaces.orgId],
    }).onDelete("cascade"),
  ],
);
