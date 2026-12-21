// SPDX-License-Identifier: Apache-2.0

import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  jsonb,
  serial,
  uuid,
  index,
  uniqueIndex,
  primaryKey,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { packageTypeEnum, packageSourceEnum, RUN_SIZES, TOOL_ADMISSIONS } from "./enums.ts";
import { user } from "./auth.ts";
import { organizations } from "./organizations.ts";
import { spaces } from "./spaces.ts";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";

/**
 * The settings a package runs with, held at two levels: per space
 * (`space_packages`) and per organization (`org_package_settings`). Declared
 * once and spread into both tables so the two levels cannot drift. Fresh
 * builders on every call: a column builder belongs to one table.
 */
function packageSettingsColumns() {
  return {
    modelId: text("model_id"),
    generationConfig: jsonb("generation_config").$type<ModelGenerationSettings>(),
    /**
     * RETIRED — a run takes the instance's `PROXY_URL`. Read only by
     * `scripts/migration/0075-retire-run-proxy-selection.ts` and the boot guard's `0075` entry; the
     * follow-up release drops it.
     */
    proxyId: text("proxy_id"),
    // NULL runs the default size.
    runSize: text("run_size", { enum: RUN_SIZES }),
    // Admin lock, only meaningful for an integration package: true refuses
    // user/end-user attempts to create their own connection on this
    // integration (POST /api/integration-connections returns 403), and keeps
    // an actor's own connection from binding unless it is shared with the
    // space. The intended workflow: admin enables this → connects → shares the
    // connection with the space → makes it the space default
    // (space_integration_defaults), since the resolver's fallback never binds a
    // shared connection.
    blockUserConnections: boolean("block_user_connections").notNull().default(false),
    // Integration only: a run is refused a connection granting more than its agent asks.
    refuseBroaderConnections: boolean("refuse_broader_connections").notNull().default(false),
  };
}

/** The `run_size` check both settings tables carry. */
function runSizeValid(tableName: string) {
  return check(
    `${tableName}_run_size_valid`,
    sql`run_size IS NULL OR run_size IN (${sql.raw(RUN_SIZES.map((v) => `'${v}'`).join(", "))})`,
  );
}

/**
 * Package PLACEMENT, per space — one row per (space, package) saying the
 * package is placed in that space, with `enabled` as its state there, plus
 * everything the space chose about how it runs: the model, the generation
 * settings, the run size, the agent's stored input values.
 *
 * A package is placed in a space when it is a system package, when the space
 * HOMES it (`packages.home_space_id`), or when a row here exists
 * (`services/package-placement.ts`). Outside the home, a row is the only way
 * in: `shared_by` names the person who placed it (`NULL` once they are gone,
 * or when a home move left the row behind).
 *
 * `enabled` has no default: every writer states whether the row it creates is
 * on. The ROW always wins over the deployment's default, which is what makes a
 * system package switchable off per space. Deactivating never deletes the row:
 * it holds the configuration, so switching a package off for a week costs
 * nothing to undo.
 *
 * Outside the home, a row is CREATED by one door (`placePackage`,
 * `services/space-packages.ts`), which asks for a published version and the
 * share authority in the home. It is DELETED by withdrawing the placement
 * (`revokePackageShare`) and by moving the home out with
 * `keep_in_previous_home: false` (`reconcilePlacementsAfterRehome`).
 */
export const spacePackages = pgTable(
  "space_packages",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    // This table carries no version: outside the package's home a space runs
    // the `latest` published version, always (RBAC spec §6.10). The draft
    // belongs to whoever can write it, and dependency versions come from the
    // agent's own manifest ranges — nothing here selects a definition.
    //
    // The agent's stored input settings for this space, in one
    // document:
    //   `values` — editor-set defaults for the agent's INPUT fields (AFPS
    //     `input.schema`). Layer 2 of the four-layer input resolution —
    //     author default (JSON Schema `default`) < editor default < schedule
    //     values < run-time caller input.
    //   `locked` — input field names the editor froze. A locked field is not
    //     overridable at launch: run-time input and schedule values naming one
    //     are refused (400 `locked_input_field`), so its effective value is
    //     always the author default merged with `values` above.
    // The wire pairs these as `values` / `locked_fields`; inside the column
    // the name `input_settings` already supplies the noun.
    inputSettings: jsonb("input_settings")
      .$type<{ values: Record<string, unknown>; locked: string[] }>()
      .notNull()
      .default({ values: {}, locked: [] }),
    ...packageSettingsColumns(),
    // The space's choice of default OAuth client per auth of an integration
    // package: auth key → `integration_oauth_clients.id` (its own client or its
    // org's). An absent key means the space inherits the org default. No
    // foreign key (jsonb): deleting a client clears the entries naming it in
    // the same transaction. Where the integration is placed without a row,
    // recording a choice creates the row with its default activation, which
    // then holds like any other per-space setting (model, run size). Withdrawing
    // the placement deletes the row and its choices: the space then inherits.
    oauthClientDefaults: jsonb("oauth_client_defaults")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    enabled: boolean("enabled").notNull(),
    sharedBy: text("shared_by").references(() => user.id, { onDelete: "set null" }),
    // A row outside the package's home that exists only because the package is
    // offered to the organization (`org_package_offers`): a DECISION about the
    // offer (switch off, configure), not a placement. Withdrawing the offer
    // deletes it; `placePackage` (a real share) sets it back to false.
    placedByOffer: boolean("placed_by_offer").notNull().default(false),
    installedAt: timestamp("installed_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.packageId] }),
    index("idx_space_packages_package_id").on(table.packageId),
    // Referencing-side index for the `user` SET NULL action.
    index("idx_space_packages_shared_by").on(table.sharedBy),
    // A map auth key → client id: an object whose values are all strings.
    check(
      "space_packages_oauth_client_defaults_shape",
      sql`jsonb_typeof(${table.oauthClientDefaults}) = 'object' AND NOT jsonb_path_exists(${table.oauthClientDefaults}, '$.* ? (@.type() <> "string")')`,
    ),
    runSizeValid("space_packages"),
  ],
);

/**
 * A package OFFERED to its organization: placed and ACTIVE in every team space of the org, present
 * and future, wherever that space holds no row of its own (a `space_packages` row always wins,
 * `enabled = false` being the sticky opt-out). Presence of the row = offered; a team space can also
 * be chosen one by one, but that is a placement, not part of the offer. A personal space is never
 * named by an offer: it derives what it reaches from its owner's team spaces at read time.
 * `offered_by` is the admin who offered it (`NULL` once they are gone). Written by
 * `services/package-org-offers.ts`; read through `packageReachesSpaceSql`
 * (`services/package-activation.ts`).
 */
export const orgPackageOffers = pgTable(
  "org_package_offers",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    offeredBy: text("offered_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.packageId] }),
    index("idx_org_package_offers_package_id").on(table.packageId),
    // Referencing-side index for the `user` SET NULL action.
    index("idx_org_package_offers_offered_by").on(table.offeredBy),
  ],
);

/**
 * A package's settings at the ORGANIZATION level, the level every space
 * inherits: a space uses its own value (`space_packages`), else this row's.
 * One row per (organization, package), independent of the offer row
 * (`org_package_offers`): settings do not place a package anywhere.
 * The organization holds default input values only, never locks: locking an
 * input stays a space's decision (`space_packages.input_settings.locked`).
 */
export const orgPackageSettings = pgTable(
  "org_package_settings",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    ...packageSettingsColumns(),
    inputValues: jsonb("input_values").$type<Record<string, unknown>>().notNull().default({}),
    // An integration only: its rule for undecided tools (`TOOL_ADMISSIONS`); NULL is `review`.
    toolAdmission: text("tool_admission", { enum: TOOL_ADMISSIONS }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.packageId] }),
    index("idx_org_package_settings_package_id").on(table.packageId),
    runSizeValid("org_package_settings"),
    check(
      "org_package_settings_tool_admission_valid",
      sql`tool_admission IS NULL OR tool_admission IN (${sql.raw(TOOL_ADMISSIONS.map((v) => `'${v}'`).join(", "))})`,
    ),
  ],
);

/**
 * RETIRED — folded into {@link spacePackages} (#2045). Read only by
 * `scripts/migration/0048-fold-package-shares.ts`, which copies every row into
 * a `space_packages` row, and by the boot guard that refuses to start until it
 * has (the `0048` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). The follow-up
 * migration drops it.
 */
export const packageShares = pgTable(
  "package_shares",
  {
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    sharedBy: text("shared_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.packageId, table.spaceId] }),
    // "What is shared WITH this space" — the library's `shared` section and the
    // read predicate both ask it, and it backs the `spaces` cascade.
    index("idx_package_shares_space_id").on(table.spaceId),
    // Referencing-side index for the `user` SET NULL action.
    index("idx_package_shares_shared_by").on(table.sharedBy),
  ],
);

export const packages = pgTable(
  "packages",
  {
    id: text("id").primaryKey(),
    orgId: uuid("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    // WHO MAY WRITE THIS PACKAGE — the one authority, read by
    // `assertPackageMutationAccess` (`apps/api/src/lib/package-access.ts`).
    // Holding `<type>:write` in THIS space is what authorizes editing,
    // publishing, renaming and deleting the package; every other space it is
    // placed in consumes it and never gains a say. It is also the other
    // PLACEMENT, and a READ grant with it — a draft nobody has been offered is
    // still readable at home.
    //
    // An ORGANIZATION package always has one: the space its author wrote it
    // in, or the organization's DEFAULT space when it belongs to no team.
    // `packages_org_package_has_home` below is that sentence as a constraint,
    // and it names the only two rows allowed to be homeless: a SYSTEM package
    // (`org_id IS NULL`), which the deployment ships readable in every space
    // rather than housing in one, and an inline run's shadow row
    // (`ephemeral`).
    //
    // Moving it moves a placement: the space left keeps the package only if it
    // keeps a `space_packages` row (`reconcilePlacementsAfterRehome`).
    //
    // `ON DELETE RESTRICT`: a space that homes packages cannot be dropped out
    // from under them. `deleteSpace` therefore refuses with 409
    // `space_homes_packages` and names them, so moving them stays the caller's
    // act, and the personal-space sweeper re-homes them to the organization's
    // default space before it deletes. Inline shadow rows are left homeless
    // for the same reason inverted: one run must not wedge its space.
    homeSpaceId: text("home_space_id").references(() => spaces.id, { onDelete: "restrict" }),
    type: packageTypeEnum("type").notNull(),
    source: packageSourceEnum("source").notNull().default("local"),
    draftManifest: jsonb("draft_manifest"),
    draftContent: text("draft_content"),
    autoInstalled: boolean("auto_installed").notNull().default(false),
    // Inline-run shadow packages (transient manifests submitted via
    // POST /api/runs/inline). Hidden from all package/agent list, search,
    // and detail endpoints. NEVER hard-delete an ephemeral row: cascade
    // would wipe the associated `runs` history. Compaction NULLs the
    // content after retention (see inline-compaction worker).
    ephemeral: boolean("ephemeral").notNull().default(false),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    lockVersion: integer("lock_version").notNull().default(1),
    forkedFrom: text("forked_from"),
  },
  (table) => [
    index("idx_packages_type").on(table.type),
    index("idx_packages_org_type").on(table.orgId, table.type),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_packages_created_by").on(table.createdBy),
    // Referencing-side index for the `spaces` RESTRICT action, and for the
    // "what does this space home" sweep the write guard and the offboarding
    // path both run.
    index("idx_packages_home_space_id").on(table.homeSpaceId),
    // Partial index sized for the compaction sweep (`ephemeral = true AND
    // created_at < now() - interval '30 days'`). Keeps the hot set tiny.
    index("idx_packages_ephemeral_created")
      .on(table.createdAt)
      .where(sql`${table.ephemeral} = true`),
    check("packages_id_format", sql`${table.id} ~ '^@[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$'`),
    // AFPS 0.1 shape gate: refuse persisting a draft manifest that declares a
    // non-0.x `schema_version`. Forward-major (1.x/2.x) manifests are rejected
    // per AFPS §2.4 — no back-compat reader, no rewrite path. Permissive when
    // `schema_version` is absent so in-flight drafts survive untouched.
    check(
      "packages_draft_manifest_v0",
      sql`"draft_manifest" IS NULL OR ("draft_manifest" ->> 'schema_version') IS NULL OR ("draft_manifest" ->> 'schema_version') LIKE '0.%'`,
    ),
    // An organization's package is always homed in one of that organization's
    // spaces (RBAC spec §6.9). Write authority is per HOME, so a homeless
    // organization package would be a package nobody in the organization can
    // author — the state `0014` exists to end, and the one this refuses to let
    // any writer re-create.
    //
    // The two exceptions are named rather than tolerated. A SYSTEM package
    // (`org_id IS NULL`) is a DELIVERY, not a residency: the deployment ships
    // it readable in every space of every organization, so no single space
    // owns it. An `ephemeral` row is an inline run's shadow manifest,
    // unreachable from every package route; giving it a home would only make
    // its space undeletable until the compaction sweep removes it
    // (`ON DELETE RESTRICT`).
    check(
      "packages_org_package_has_home",
      sql`${table.orgId} IS NULL OR ${table.ephemeral} OR ${table.homeSpaceId} IS NOT NULL`,
    ),
  ],
);

export const packageVersions = pgTable(
  "package_versions",
  {
    id: serial("id").primaryKey(),
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    integrity: text("integrity").notNull(),
    artifactSize: integer("artifact_size").notNull(),
    manifest: jsonb("manifest").notNull(),
    yanked: boolean("yanked").notNull().default(false),
    yankedReason: text("yanked_reason"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("package_versions_pkg_version_unique").on(table.packageId, table.version),
    // Referencing-side index for the `user` SET NULL action (0048).
    // Postgres indexes only the REFERENCED side of a foreign key; without
    // this, deleting one user seq-scans this table under the deletion's lock.
    index("idx_package_versions_created_by").on(table.createdBy),
    // AFPS 0.1 shape gate: published version snapshots MUST carry a 0.x
    // `schema_version` when present. Mirrors the draft-side gate on `packages`
    // so the wire and the persisted snapshot never disagree.
    check(
      "package_versions_manifest_v0",
      sql`"manifest" IS NULL OR ("manifest" ->> 'schema_version') IS NULL OR ("manifest" ->> 'schema_version') LIKE '0.%'`,
    ),
  ],
);

export const packageDistTags = pgTable(
  "package_dist_tags",
  {
    packageId: text("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
    versionId: integer("version_id")
      .notNull()
      .references(() => packageVersions.id, { onDelete: "cascade" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.packageId, table.tag] })],
);

/**
 * Per-version dependency index — a flattened projection of
 * `package_versions.manifest.dependencies`.
 *
 * AFPS §4.1 makes dependency values polymorphic: each entry is EITHER a
 * bare semver range string OR an object `{ version, scopes?, auth_key?, ... }`
 * carrying per-dependency configuration. The canonical, lossless form lives
 * on `package_versions.manifest`; this table stores ONLY the flattened
 * `(dep_scope, dep_name, dep_type, version_range)` tuple so the resolver,
 * dist-tag retargeter, and registry search can use plain SQL joins / indexes
 * instead of walking the JSONB blob.
 *
 * Treat this table as a derived index: when adding a new polymorphic field
 * (e.g. AFPS picks up new per-dep config), update the manifest schema first,
 * then decide whether the new field deserves a column here. The flattener
 * lives in `@appstrate/core/dependencies.storeVersionDependencies`.
 */
export const packageVersionDependencies = pgTable(
  "package_version_dependencies",
  {
    id: serial("id").primaryKey(),
    versionId: integer("version_id")
      .notNull()
      .references(() => packageVersions.id, { onDelete: "cascade" }),
    depScope: text("dep_scope").notNull(),
    depName: text("dep_name").notNull(),
    depType: packageTypeEnum("dep_type").notNull(),
    /** Flattened semver range string. Canonical polymorphic form lives on `package_versions.manifest`. */
    versionRange: text("version_range").notNull(),
  },
  (table) => [
    uniqueIndex("pkg_ver_deps_unique").on(
      table.versionId,
      table.depScope,
      table.depName,
      table.depType,
    ),
  ],
);
