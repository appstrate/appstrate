// SPDX-License-Identifier: Apache-2.0

import {
  pgTable,
  text,
  timestamp,
  boolean,
  uuid,
  integer,
  bigint,
  jsonb,
  index,
  uniqueIndex,
  primaryKey,
  check,
  foreignKey,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { CREDENTIAL_DEATH_CAUSES, type CredentialDeathCause } from "@appstrate/core/sidecar-types";
import { orgRoleEnum, invitationStatusEnum } from "./enums.ts";
import { user } from "./auth.ts";
import { spaceRoles, spaces } from "./spaces.ts";
import { SPACE_ROLE_PRESETS, type SpaceAssignment } from "@appstrate/core/permissions";
import type { ModelCost, ModelInputModality } from "@appstrate/core/module";

export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").unique().notNull(),
    // Visual identity, shared with agents and spaces: `lucide:<name>`,
    // `emoji:<one emoji>`, or an uploaded image inline as `data:image/webp;base64,<…>`
    // or `data:image/png;base64,<…>` (at most 16 KiB — `organizations_icon_length`).
    // Null renders the organization's initial.
    icon: text("icon"),
    // A palette key (`blue`, `emerald`, …), validated by the application so a new
    // colour needs no migration. Null derives the colour from the id.
    color: text("color"),
    orgSettings: jsonb("org_settings").notNull().default({}),
    // The org's personal-space default role (RBAC spec §3.6), as `space_members` holds a role:
    // a preset or a custom role id, never both, neither = `admin`.
    personalSpacePresetRole: text("personal_space_preset_role", { enum: SPACE_ROLE_PRESETS }),
    personalSpaceRoleId: text("personal_space_role_id"),
    // The org's default model — a flat model id that may name a system model
    // (SYSTEM_PROVIDER_KEYS) OR an `org_models.id` (UUID). A pointer rather than
    // an `is_default` boolean on `org_models` so the default can point at a
    // system model too (mirrors the integration `client_ref` pattern): picking
    // any row — system or custom — makes exactly that row the default. NULL ⇒ no
    // explicit default; the resolution cascade falls to the system-flagged model.
    // No FK: a system id is not a DB row. Stale custom ids are cleared on delete
    // and ignored by the resolver (it falls through to the cascade).
    defaultModelId: text("default_model_id"),
    // The org's default proxy — same pointer pattern as `default_model_id`: a flat
    // proxy id naming a system proxy (SYSTEM_PROXIES) OR an `org_proxies.id` (UUID).
    // A pointer rather than an `is_default` boolean on `org_proxies` so the default
    // can point at a system proxy too; picking any row — system or custom — makes
    // exactly that one the default. NULL ⇒ no explicit default; the resolver falls
    // to the system-flagged proxy then `PROXY_URL`. No FK (a system id is not a DB
    // row); stale custom ids are cleared on delete and ignored by the resolver.
    defaultProxyId: text("default_proxy_id"),
    // Running total of durable file bytes stored by this org. Maintained
    // transactionally alongside `files` insert/delete so the synchronous
    // org-storage quota check (`ORG_STORAGE_QUOTA_BYTES`) needs no aggregate
    // scan. bigint (mode: number) — total storage far exceeds the int4 ceiling.
    // FK cascade deletes (run/chat-session/end-user/space removed) drop
    // `files` rows WITHOUT the space-level decrement, so the counter can drift
    // high; `reconcileOrgFileBytes()` (files.ts GC loop, ~daily) recomputes
    // it from `SUM(files.size)` and corrects the drift.
    filesBytesUsed: bigint("files_bytes_used", { mode: "number" }).notNull().default(0),
    // Per-org durable-file storage limit, in bytes. NULL = no per-org override
    // (the org falls back to the global env quota). Resolution order the write path
    // enforces (see `effectiveOrgStorageLimit` in files.ts):
    //   organizations.files_bytes_limit ?? env.ORG_STORAGE_QUOTA_BYTES ?? unlimited
    // Pilotable per-org by a billing module — the billing module
    // (`@appstrate/module-billing`) — via the narrow
    // `PlatformServices.setFileStorageLimit` capability. The core stays
    // billing-neutral: this is a technical byte ceiling, never a plan or price.
    // bigint (mode: number) — mirrors `files_bytes_used` above.
    filesBytesLimit: bigint("files_bytes_limit", { mode: "number" }),
    // When a deletion was reserved, NULL otherwise. Set before `onOrgDelete`, so a DELETE that
    // failed in a hook finds the reservation standing and resumes.
    deletingAt: timestamp("deleting_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  // Annotated: the composite FK below references `space_roles`, which references this table.
  (table): PgTableExtraConfigValue[] => [
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_organizations_created_by").on(table.createdBy),
    // RESTRICT like `space_members.custom_role_id`; composite so the role is one of this org's.
    foreignKey({
      name: "organizations_personal_space_role_fk",
      columns: [table.personalSpaceRoleId, table.id],
      foreignColumns: [spaceRoles.id, spaceRoles.orgId],
    }).onDelete("restrict"),
    index("idx_organizations_personal_space_role_id").on(table.personalSpaceRoleId),
    check(
      "organizations_personal_space_role_one_shape",
      sql`num_nonnulls(personal_space_preset_role, personal_space_role_id) <= 1`,
    ),
    check(
      "organizations_personal_space_preset_valid",
      sql`personal_space_preset_role IS NULL OR personal_space_preset_role IN (${sql.raw(SPACE_ROLE_PRESETS.map((v) => `'${v}'`).join(", "))})`,
    ),
    // Backstop behind the application's icon validation: the largest image icon
    // (`data:image/webp;base64,` + 12 000 bytes encoded) is 16 023 bytes, its PNG
    // twin one byte shorter.
    check("organizations_icon_length", sql`octet_length(icon) <= 16384`),
  ],
);

export const organizationMembers = pgTable(
  "org_members",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: orgRoleEnum("role").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.userId] }),
    index("idx_org_members_user_id").on(table.userId),
  ],
);

/**
 * Pending invitations to join an org.
 *
 * NOTE — there are deliberately no `accepted_by` / `accepted_at` columns, and
 * no `idx_org_invitations_accepted_by`. There were, written by
 * `markInvitationAccepted` (`services/invitations.ts`) beside the
 * `status = 'accepted'` flip, and read by nothing: `getOrgInvitations` — the
 * only list — filters `status = 'pending'`, so an accepted row never reaches
 * the route at all, and neither column appears in any DTO, OpenAPI schema or
 * SPA read. The two assertions in `invitations.test.ts` were the entire
 * readership, i.e. a test that only proved the write happened.
 *
 * The `status` enum already records THAT an invitation was accepted; who
 * accepted it and when is in the audit log, which outlives the row (the org
 * delete drops every invitation with it). Dropped by `0055`.
 *
 * That audit substitute is NOT something the drop inherited — it did not exist
 * when the columns went. `POST /invite/:token/accept` wrote no audit record at
 * all, so for the length of one review the attribution was simply gone, backed
 * by a claim nobody had implemented. The route now writes
 * `org.invitation_accepted` (`routes/invitations.ts`) AFTER the claim is won,
 * so the loser of a concurrent accept logs nothing, and
 * `invitations.test.ts` asserts the actor, the timestamp and the payload.
 * Delete that write and this paragraph becomes false again.
 *
 * If acceptance attribution is ever wanted on this TABLE, it needs a reader
 * designed with it — not these columns revived.
 */
export const orgInvitations = pgTable(
  "org_invitations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    token: text("token").notNull().unique(),
    email: text("email").notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    role: orgRoleEnum("role").notNull(),
    /**
     * Space memberships applied when the invitation is accepted (RBAC spec
     * §5). Wire-shaped because it is written straight from the validated
     * invite body and read straight back onto it:
     * `[{ spaceId, preset_role } | { spaceId, custom_role_id }]`.
     */
    spaceAssignments: jsonb("space_assignments")
      .$type<ReadonlyArray<SpaceAssignment>>()
      .notNull()
      .default([]),
    status: invitationStatusEnum("status").notNull().default("pending"),
    invitedBy: text("invited_by").references(() => user.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_org_invitations_org_id").on(table.orgId),
    index("idx_org_invitations_email").on(table.email),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_org_invitations_invited_by").on(table.invitedBy),
    // One pending invitation per (org, email): a second invite for the same
    // address must extend or edit the existing one, never silently replace it
    // and invalidate a link already shared (0056). `email` is stored
    // lower-cased and trimmed by `createInvitation`, so the index needs no
    // expression. Concurrent creates race on this index; the service maps
    // the unique violation to `invitation_already_pending`.
    uniqueIndex("uq_org_invitations_pending")
      .on(table.orgId, table.email)
      .where(sql`${table.status} = 'pending'`),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_api_keys_org_id").on(table.orgId),
    index("idx_api_keys_space_id").on(table.spaceId),
    uniqueIndex("idx_api_keys_key_hash").on(table.keyHash),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_api_keys_created_by").on(table.createdBy),
  ],
);

export const orgProxies = pgTable(
  "org_proxies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    urlEncrypted: text("url_encrypted").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    // The default proxy is an org-level pointer (`organizations.default_proxy_id`),
    // not a per-row boolean — so it can point at a system proxy too. See the
    // column comment on `organizations`.
    source: text("source").notNull().default("custom"), // "built-in" | "custom"
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_org_proxies_org_id").on(table.orgId),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_org_proxies_created_by").on(table.createdBy),
    check("org_proxies_source_valid", sql`source IN ('built-in', 'custom')`),
  ],
);

/**
 * Which side's connections serve a model configuration (`model_configs.provided_by`), distinct
 * from a connection's `owner_type` (`docs/CASING_CONVENTIONS.md`).
 */
export const MODEL_CONFIG_PROVIDED_BY = ["organization", "members"] as const;
export type ModelConfigProvidedBy = (typeof MODEL_CONFIG_PROVIDED_BY)[number];

/**
 * A model configuration: what the organization offers of one catalog family
 * (`catalogFamilyOf`, `catalogProviderId ?? providerId`), or of one endpoint of a gateway
 * provider (`baseUrlOverridable`). Its connections (`model_provider_credentials.config_id`)
 * hold the secrets, its models (`org_models.config_id`) the ids it offers.
 *
 * `provider_id` is the family's representative registry key (`configProviderOf`):
 * `anthropic` takes an Anthropic API key and a Claude Code subscription alike.
 * `base_url` is set for a gateway only: the endpoint is the configuration's, so a
 * member's own connection to it sends traffic where the organization chose.
 * `provided_by` says which side's connections serve it: the organization's alone, or each
 * member's own (none serves a call nobody pays for: schedules, API keys, end users).
 *
 * Which provider fits which configuration lives in the registry (code), so the
 * service guards it at creation and pairing; SQL cannot.
 */
export const modelConfigs = pgTable(
  "model_configs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    label: text("label").notNull(),
    baseUrl: text("base_url"),
    providedBy: text("provided_by", { enum: MODEL_CONFIG_PROVIDED_BY })
      .notNull()
      .default("organization"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_model_configs_org_id").on(t.orgId),
    // Referencing-side index for the `user` SET NULL action (0048).
    index("idx_model_configs_created_by").on(t.createdBy),
    // Target of the composite `(config_id, org_id)` FKs below: a connection, a model or a
    // pairing can only point at a configuration of its own organization.
    uniqueIndex("uq_model_configs_id_org_id").on(t.id, t.orgId),
    check("model_configs_provided_by_valid", sql`provided_by IN ('organization', 'members')`),
  ],
);

/**
 * Unified credentials table for LLM model providers (API-key + OAuth alike).
 *
 * The sole credential store. `provider_id` is a free-text registry key (e.g. "openai",
 * "anthropic") — NOT a FK to `packages.id`. Inference wire format and default
 * base URL are read from the platform registry
 * (`apps/api/src/services/model-providers/registry.ts`) keyed by
 * `provider_id`, which is the connection's TYPE (an Anthropic API key and a Claude Code
 * subscription both serve the `anthropic` configuration). The endpoint is the
 * configuration's (`model_configs.base_url`).
 *
 * The encrypted blob's plaintext is a tagged union:
 *   { kind: "api_key", apiKey: string }
 *   { kind: "oauth",   accessToken, refreshToken, expiresAt, accountId?,
 *                       scopesGranted: string[] }
 *
 * Decryption goes through `services/model-provider-credentials.loadCredentials`,
 * which fans out to the right code path based on the registry's `authMode`.
 */
export const modelProviderCredentials = pgTable(
  "model_provider_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    providerId: text("provider_id").notNull(),
    credentialsEncrypted: text("credentials_encrypted").notNull(),
    /**
     * RETIRED — the endpoint is the configuration's (`model_configs.base_url`). Only
     * `scripts/migration/0062-model-configs.ts` reads it; the follow-up release drops it.
     */
    baseUrlOverride: text("base_url_override"),
    /**
     * The configuration this connection serves. Nullable only until script 0062 has
     * filled every row (the boot guard refuses to start before); the follow-up release
     * sets NOT NULL.
     */
    configId: uuid("config_id"),
    /**
     * Denormalized OAuth token expiry — duplicates `blob.expiresAt` from the
     * encrypted blob to enable an efficient SQL filter in the background
     * refresh sweep (avoids decrypting every row to test a single timestamp).
     *
     * The blob remains the source of truth; this column is a cache, written
     * by `updateOAuthCredentialTokens` (whenever the next blob's expiry differs) and by
     * `createOAuthCredential` / `reconnectOAuthCredential`. NULL for api-key
     * credentials and OAuth blobs without an upstream-supplied expiry. The
     * background refresh sweep reads it: a row with a NULL expiry is never due.
     */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // Consecutive token-refresh failures classified as *transient* (network /
    // 5xx / parse — NOT `invalid_grant`, which flips `needsReconnection`
    // immediately). A transient failure on a still-valid token is a no-op for
    // the credential's usability (cached token keeps working), but a token that
    // is expired AND has failed refresh repeatedly is effectively dead while
    // looking healthy. This counter, gated on `expiresAt < now() - grace`,
    // escalates such a credential to `needsReconnection` so the dashboard and
    // the inference read path surface an actionable re-connect prompt instead
    // of every run dying opaquely. Reset to 0 on any successful token write
    // (`updateOAuthCredentialTokens`). Mirrors
    // `integration_connections.refresh_failure_count`.
    refreshFailureCount: integer("refresh_failure_count").notNull().default(0),
    // An api-key credential reuses the counter for consecutive upstream 401s,
    // reset by any successful call (`clearModelCredentialRejections`).
    /**
     * When the background refresh sweep last visited the row, or a credential was last written
     * (`createOAuthCredential`, `reconnectOAuthCredential`, `updateOAuthCredentialTokens`). NULL =
     * never visited, so due. The sweep's due predicate reads it: one visit per row per day.
     */
    refreshCheckedAt: timestamp("refresh_checked_at", { withTimezone: true }),
    /**
     * The credential's death flag, the only authority: the blob carries none. Written by the flip
     * points with `needsReconnectionCause` / `needsReconnectionAt` in the same UPDATE, cleared by
     * create / reconnect. The background refresh sweep skips a flagged row without decrypting it.
     */
    needsReconnection: boolean("needs_reconnection").notNull().default(false),
    // NULL on a flagged row = died before they were recorded; NULL whenever not flagged.
    needsReconnectionCause: text("needs_reconnection_cause").$type<CredentialDeathCause>(),
    needsReconnectionAt: timestamp("needs_reconnection_at", { withTimezone: true }),
    /**
     * Set aside by whoever manages it: it serves no call, the next connection of its
     * configuration does, until it is resumed. Its secret stays stored and refreshed.
     */
    suspended: boolean("suspended").notNull().default(false),
    // The flag mirrors `suspended_at` the way `needs_reconnection` mirrors `needs_reconnection_at`;
    // the CHECK `model_provider_credentials_suspended_record` keeps them in step. Written with it,
    // cleared on resume. `suspendedBy` is NULL for a delegate suspender, once that user is deleted,
    // or when not recorded (rows suspended before the column existed).
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    suspendedBy: text("suspended_by").references(() => user.id, { onDelete: "set null" }),
    // NOTE — there is deliberately no `last_refresh_failure_at` here. There was
    // one, written beside `refresh_failure_count` on every transient refresh
    // failure and read by nothing: no route, no DTO, no OpenAPI field, no
    // module consumer, no predicate. Its only readers were the integration
    // tests asserting the write happened. `refresh_failure_count` is the
    // column that drives the reconnect escalation; the timestamp was never
    // part of that predicate. Dropped by `0044_finish_file_rename`. If "when
    // did refresh last fail" is ever needed, build the reader first — a column
    // with no reader is not telemetry, it is write amplification.
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    // NULL = organization connection: serves every model of its configuration, for every caller.
    // Set = personal connection of that user: usable only by them, on their own calls, while its
    // configuration is provided by members, and deleted with their account. The rule is the
    // same for an API key and for a subscription (OAuth).
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_model_provider_credentials_org_provider").on(t.orgId, t.providerId),
    index("idx_model_provider_credentials_owner").on(t.ownerUserId),
    // Partial index — only OAuth rows have a non-null expiry. Keeps the
    // index small even on installations with millions of api-key rows.
    index("idx_model_provider_credentials_expires_at_oauth")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_model_provider_credentials_created_by").on(t.createdBy),
    // Referencing-side index for the `user` SET NULL action of `suspended_by`.
    index("idx_model_provider_credentials_suspended_by").on(t.suspendedBy),
    index("idx_model_provider_credentials_config_id").on(t.configId),
    // Tenant integrity; a NULL `config_id` passes (MATCH SIMPLE).
    foreignKey({
      name: "model_provider_credentials_config_id_org_id_fk",
      columns: [t.configId, t.orgId],
      foreignColumns: [modelConfigs.id, modelConfigs.orgId],
    }).onDelete("cascade"),
    check(
      "model_provider_credentials_needs_reconnection_cause_valid",
      sql`needs_reconnection_cause IS NULL OR needs_reconnection_cause IN (${sql.raw(CREDENTIAL_DEATH_CAUSES.map((v) => `'${v}'`).join(", "))})`,
    ),
    check(
      "model_provider_credentials_suspended_record",
      sql`suspended = (suspended_at IS NOT NULL)`,
    ),
    check(
      "model_provider_credentials_needs_reconnection_record",
      sql`needs_reconnection OR (needs_reconnection_cause IS NULL AND needs_reconnection_at IS NULL)`,
    ),
  ],
);

/**
 * One-shot pairing tokens that bridge the dashboard "Connect Claude Pro"
 * button with the `npx @appstrate/connect-helper <token>` loopback OAuth
 * helper running on the user's machine.
 *
 * Redeem authenticates with the token alone and has no principal: before it
 * writes, it judges the minter (`user_id`) again on their current role. A new
 * credential takes the owner recorded at mint (`owner_user_id`); a reconnect
 * keeps the owner of the credential it updates.
 *
 * Lifecycle:
 *   1. Dashboard POST /api/model-providers-oauth/pairing → row INSERTed,
 *      plaintext token returned to the browser ONCE (never re-served).
 *   2. Helper decodes the token client-side, runs the provider's loopback
 *      OAuth dance, then POSTs the resulting credentials to
 *      /api/model-providers-oauth/pair/redeem using the pairing token as
 *      Bearer credentials. The platform-side Bearer auth re-hashes the
 *      secret portion (SHA-256, base64url) and looks the row up by
 *      `token_hash`.
 *   3. The `consumePairing()` UPDATE atomically sets `consumed_at = now()`
 *      and returns the row only if it was previously unconsumed and
 *      unexpired — guaranteeing single-use semantics under concurrent
 *      retries.
 *   4. The redeem then links the credential it wrote (`credential_id`) or,
 *      when it ends without one, records `failed_at`.
 *   5. A background worker DELETEs rows past `expires_at + 1h` so the
 *      table never grows unboundedly. Consumed rows are kept for the
 *      grace window so audit/UI status reads can still reflect them.
 *
 * The plaintext token is `appp_<base64url(header)>.<base64url(secret)>`
 * — only the SHA-256 of the secret portion is persisted. The header
 * (platform URL + providerId) is carried inside the token itself so the
 * helper can decode it without an extra round-trip.
 */
export const modelProviderPairings = pgTable(
  "model_provider_pairings",
  {
    /** App-generated id with `pair_` prefix (matches the `apst_`/`pair_` log conventions). */
    id: text("id").primaryKey(),
    /** SHA-256 of the secret portion, base64url-encoded. The plaintext is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /**
     * Owner chosen at mint, with the meaning of
     * `model_provider_credentials.owner_user_id`: NULL = an organization
     * credential, set = that member's personal one. A new credential is
     * written with it. On a reconnect it is the target credential's owner as
     * read at mint, and redeem does not read it: it judges the credential row
     * as it is then. `user_id` is the member who minted the pairing, whichever
     * owner applies.
     */
    ownerUserId: text("owner_user_id").references(() => user.id, { onDelete: "cascade" }),
    /** Provider id from the OAuth model provider registry. */
    providerId: text("provider_id").notNull(),
    /**
     * Existing credential targeted by a reconnect pairing. NULL for a new
     * connection. Deliberately not a foreign key: if the credential is
     * deleted while the helper is running, redeem must retain the original
     * target id and fail instead of silently falling back to create mode.
     */
    reconnectCredentialId: uuid("reconnect_credential_id"),
    /**
     * The configuration a new connection joins, when the mint named one. NULL: the
     * redeem finds or creates the provider's configuration (`ensureModelConfig`).
     */
    configId: uuid("config_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** When the token was redeemed, whether or not the redeem produced a credential. NULL = never redeemed. */
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    /** When a redeem that consumed the token ended without a credential. */
    failedAt: timestamp("failed_at", { withTimezone: true }),
    // NOTE — there is deliberately no `consumed_from_ip` here. There was one,
    // written by `consumePairing` (`services/model-providers/pairings.ts`) and
    // read by nothing: no route, no DTO, no OpenAPI field, no module consumer.
    // Its "for audit" justification did not survive two facts:
    // `cleanupExpiredPairings` DELETEs the row an hour after expiry, and the
    // audit entry `handlePairRedeem` writes at redeem time omits the IP — so
    // the forensic trail it was meant to leave was erased, and the record that
    // survives never carried it. Dropped by `0044_finish_file_rename`. If the
    // consuming IP is wanted, put it in the audit `after` payload, which
    // outlives the row — do not re-add a column nothing reads.
    /**
     * Final `model_provider_credentials.id` created or reconnected by the
     * helper. NULL while pending; surfaced via `GET /pairing/:id` after redeem
     * so the UI can act on the result without polling the credential list.
     *
     * The FK is declared in the table-config block below with an EXPLICIT
     * name: drizzle's generated one,
     * `model_provider_pairings_credential_id_model_provider_credentials_id_fk`,
     * is 70 bytes and Postgres truncates silently at 63. See the block.
     */
    credentialId: uuid("credential_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_model_provider_pairings_org_id").on(table.orgId),
    index("idx_model_provider_pairings_config_id").on(table.configId),
    // Tenant integrity; a NULL `config_id` passes (MATCH SIMPLE).
    foreignKey({
      name: "model_provider_pairings_config_id_org_id_fk",
      columns: [table.configId, table.orgId],
      foreignColumns: [modelConfigs.id, modelConfigs.orgId],
    }).onDelete("cascade"),
    // NOTE — there is deliberately no `expires_at` index.
    //
    // There was one, partial on `consumed_at IS NULL`, justified as "only
    // unconsumed rows matter for the cleanup scan". The cleanup scan
    // (`services/model-providers/pairings.cleanupExpiredPairings`) is
    // `DELETE ... WHERE expires_at < cutoff` with no `consumed_at` predicate —
    // it deletes consumed rows too, on purpose, since the grace window is what
    // bounds the table. The planner can therefore never prove the partial
    // index's predicate and never used it, so it was maintained on every
    // pending-pairing write and read by nothing. The only other `expires_at`
    // reader, `consumePairing`, is anchored on the unique `token_hash`.
    // If the cleanup scan ever becomes hot, add a NON-partial index on
    // `expires_at` — the partial shape cannot serve that query.
    //
    // EXPLICITLY NAMED (migration 0055). Drizzle's generated name,
    // `model_provider_pairings_credential_id_model_provider_credentials_id_fk`,
    // is 70 bytes; Postgres truncates identifiers past 63 at creation, without
    // a warning, so the catalog has only ever held
    // `model_provider_pairings_credential_id_model_provider_credential`. The
    // schema, the snapshot and `0000_init.sql` all carried the 70-byte form,
    // and the first statement to address it by name — the
    // `DROP CONSTRAINT "<declared name>"` drizzle-kit emits when an FK's
    // `onDelete` or target changes — would have errored 42704 and aborted the
    // whole pending batch.
    foreignKey({
      columns: [table.credentialId],
      foreignColumns: [modelProviderCredentials.id],
      name: "model_provider_pairings_credential_id_fk",
    }).onDelete("set null"),
    // A personal credential is minted for the member minting it, never for another member.
    check(
      "model_provider_pairings_owner_is_minter",
      sql`owner_user_id IS NULL OR owner_user_id = user_id`,
    ),
    // A redeem ends with a credential or a failure, never both; only a consumed token fails.
    check(
      "model_provider_pairings_outcome_single",
      sql`NOT (credential_id IS NOT NULL AND failed_at IS NOT NULL)`,
    ),
    check(
      "model_provider_pairings_failed_consumed",
      sql`failed_at IS NULL OR consumed_at IS NOT NULL`,
    ),
  ],
);

export const orgModels = pgTable(
  "org_models",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    modelId: text("model_id").notNull(),
    /**
     * The configuration offering this model; its connections serve it. Nullable only
     * until script 0062 has filled every row (the boot guard refuses to start before);
     * the follow-up release sets NOT NULL.
     */
    configId: uuid("config_id"),
    /**
     * RETIRED — the provider is the configuration's. Only
     * `scripts/migration/0062-model-configs.ts` reads it; the follow-up release drops it.
     */
    providerId: text("provider_id"),
    /**
     * RETIRED — a model is served by its configuration's connections, not bound to one.
     * Only `scripts/migration/0062-model-configs.ts` reads it; the follow-up release drops it.
     */
    credentialId: uuid("credential_id"),
    input: jsonb("input").$type<ModelInputModality[]>(),
    contextWindow: integer("context_window"), // 200000 | null
    maxTokens: integer("max_tokens"), // 16384 | null
    reasoning: boolean("reasoning"), // true | null
    cost: jsonb("cost").$type<ModelCost>(), // $/M tokens
    enabled: boolean("enabled").notNull().default(true),
    // Model-alias flag (LLM-gateway alias pattern). When true, this row's `id`
    // is a public alias and its real binding (`modelId` + the configuration's
    // provider/baseUrl) is stripped from user-facing surfaces; the sidecar
    // rewrites the `model` field in both directions. The real id stays
    // server-side (resolution + private `llm_usage` ledger).
    aliased: boolean("aliased").notNull().default(false),
    // The default model is an org-level pointer (`organizations.default_model_id`),
    // not a per-row boolean — so it can point at a system model too. See the
    // column comment on `organizations`.
    source: text("source").notNull().default("custom"), // "built-in" | "custom"
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("idx_org_models_org_id").on(table.orgId),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_org_models_created_by").on(table.createdBy),
    index("idx_org_models_config_id").on(table.configId),
    // Tenant integrity; a NULL `config_id` passes (MATCH SIMPLE).
    foreignKey({
      name: "org_models_config_id_org_id_fk",
      columns: [table.configId, table.orgId],
      foreignColumns: [modelConfigs.id, modelConfigs.orgId],
    }).onDelete("cascade"),
    // One direct row per (configuration, model), so usage cannot split across
    // duplicates. Deliberate aliases keep their own reporting identity.
    uniqueIndex("uq_org_models_config_model")
      .on(table.configId, table.modelId)
      .where(sql`${table.aliased} = false`),
    check("org_models_source_valid", sql`source IN ('built-in', 'custom')`),
  ],
);
