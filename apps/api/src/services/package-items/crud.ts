// SPDX-License-Identifier: Apache-2.0

import { eq, and, or, ne, desc, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { packages } from "@appstrate/db/schema";
import type { Package } from "@appstrate/db/schema";
import { type PackageTypeConfig } from "./config.ts";
import { buildStoredManifest } from "./manifest.ts";
import { enqueueStorageDeletion } from "../storage-deletion.ts";
import { packageStorageDeletionJobs } from "../package-storage-deletion.ts";
import { asRecord } from "@appstrate/core/safe-json";
import { ApiError } from "@appstrate/core/api-errors";
import { isReservedScope, parseScopedName } from "@appstrate/core/naming";
import {
  getLocalServer,
  isUnauthenticatedIntegration,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { sourceKindOrNone } from "../integration-manifest-helpers.ts";
import {
  orgOrSystemFilter,
  getPackageDisplayName,
  getPackageIcon,
  notEphemeralFilter,
} from "../../lib/package-helpers.ts";
import { parseDraftManifest } from "../../lib/manifest-utils.ts";
import { toISORequired } from "../../lib/date-helpers.ts";
import { scopedWhere, type DbOrTx } from "../../lib/db-helpers.ts";
import { lockIdleAgent } from "../state/runs.ts";
import { activeInSpaces, activeSpaceIds } from "../space-packages.ts";

export class PackageAlreadyExistsError extends Error {
  constructor(public packageId: string) {
    super(`A package with identifier '${packageId}' already exists`);
    this.name = "PackageAlreadyExistsError";
  }
}

// ─────────────────────────────────────────────
// Generic package lookup
// ─────────────────────────────────────────────

/** Get a raw package row by ID (no org filter — used for import collision checks). */
export async function getPackageById(id: string): Promise<Package | null> {
  const rows = await db.select().from(packages).where(eq(packages.id, id)).limit(1);
  return rows[0] ?? null;
}

// ─────────────────────────────────────────────
// Helpers (private)
// ─────────────────────────────────────────────

/**
 * The two AFPS §4.1 dependency maps on a manifest. Compile-time constants —
 * they are interpolated as SQL literals below, never user input.
 */
const DEPENDENCY_MAPS = ["skills", "integrations"] as const;
type DependencyMap = (typeof DEPENDENCY_MAPS)[number];

/**
 * SQL for one dependency map of `packages.draft_manifest`, normalized to an
 * empty object when it is absent or not an object. Both `jsonb_object_keys`
 * and `jsonb_exists` reject non-object input, and a hand-edited manifest whose
 * `dependencies.skills` is a string must not take down the catalog read.
 */
function dependencyMapSql(map: DependencyMap) {
  const expr = sql`${packages.draftManifest} -> 'dependencies' -> ${map}::text`;
  return sql`(case when jsonb_typeof(${expr}) = 'object' then ${expr} else '{}'::jsonb end)`;
}

/** SQL mirroring {@link getPackageDisplayName}: manifest `display_name` when it is a string, else the id. */
const displayNameSql = sql<string>`(case
  when jsonb_typeof(${packages.draftManifest} -> 'display_name') = 'string'
  then ${packages.draftManifest} ->> 'display_name'
  else ${packages.id}
end)`;

/**
 * Find packages that depend on the target package (via manifest dependencies).
 *
 * Evaluated in SQL: the previous implementation pulled EVERY org package's
 * `draft_manifest` jsonb into the process to answer a boolean question, on
 * both the item-detail read and the delete pre-check.
 */
async function findDependentPackages(
  orgId: string,
  targetPackageId: string,
): Promise<{ id: string; display_name: string }[]> {
  const declaresTarget = or(
    ...DEPENDENCY_MAPS.map(
      (map) => sql`jsonb_exists(${dependencyMapSql(map)}, ${targetPackageId})`,
    ),
  )!;

  return db
    .select({ id: packages.id, display_name: displayNameSql })
    .from(packages)
    .where(
      and(
        scopedWhere(packages, { orgId }),
        notEphemeralFilter(),
        ne(packages.id, targetPackageId),
        declaresTarget,
      ),
    )
    .orderBy(packages.id);
}

/**
 * `used_by_agents` for every package of the org, computed in SQL.
 *
 * One row per declared dependency edge (a short package id string) instead of
 * one full `draft_manifest` jsonb per org package — the counting loop only
 * ever needed the KEYS of the three dependency maps. Semantics are preserved
 * edge-for-edge, including a package that declares the same id under two maps
 * counting twice, and a package counting itself.
 *
 * The one behavioral difference is a strict improvement: a malformed manifest
 * (invalid scoped name, non-string version range) used to make
 * `extractDependencies` throw and 500 the whole catalog read. Here such a key
 * is simply counted under an id no package can have, so it matches nothing.
 */
export async function countDependencyEdges(
  orgId: string,
  /** Count only the edges to this package (one package's detail read), skipping every other manifest. */
  dependencyId?: string,
): Promise<Map<string, number>> {
  const branches = DEPENDENCY_MAPS.map((map) =>
    db
      .select({
        depId: sql<string>`jsonb_object_keys(${dependencyMapSql(map)})`.as("dep_id"),
      })
      .from(packages)
      // Ephemeral shadow packages are transient and never referenced by other
      // packages, so filtering them out also skips their (empty) dependencies.
      .where(
        and(
          scopedWhere(packages, { orgId }),
          notEphemeralFilter(),
          dependencyId === undefined
            ? undefined
            : sql`jsonb_exists(${dependencyMapSql(map)}, ${dependencyId})`,
        ),
      ),
  );

  const rows = await unionAll(branches[0]!, branches[1]!, ...branches.slice(2));

  const countMap = new Map<string, number>();
  for (const row of rows) {
    if (dependencyId !== undefined && row.depId !== dependencyId) continue;
    countMap.set(row.depId, (countMap.get(row.depId) ?? 0) + 1);
  }
  return countMap;
}

// ─────────────────────────────────────────────
// Create / Update with optimistic locking
// ─────────────────────────────────────────────

export interface CreateItemInput {
  id: string;
  name?: string;
  description?: string;
  content: string;
  createdBy?: string;
  /**
   * The space whose `<type>:write` will govern this package
   * (`packages.home_space_id`). REQUIRED: every organization package has a
   * home (`packages_org_package_has_home`), and every door that creates one
   * runs inside a space context — the authoring routes, the ZIP and bundle
   * imports, the fork, the new organization's demo agent. A per-org MCP bearer
   * token reaches those routes through the in-process re-entry, which resolves
   * the organization's DEFAULT space (`requireSpaceContext`), so even the
   * space-less-looking caller arrives with one.
   */
  homeSpaceId: string;
}

/**
 * Refuse an organization package under a scope the platform owns
 * (`isReservedScope`): `@appstrate/*` is the system packages' namespace, and
 * `@inline/*` the inline runs' shadow packages, which every reader of that
 * prefix takes for an ephemeral shadow. A package id is caller-chosen on the
 * JSON create, the ZIP/GitHub imports and the bundle import, so the org slug
 * being unreserved is not enough. Asked by {@link createOrgItem} and by the
 * bundle import's own insert — the two writers of an organization package row.
 */
export function assertPackageScopeNotReserved(packageId: string): void {
  const scope = parseScopedName(packageId)?.scope;
  if (scope === undefined || !isReservedScope(scope)) return;
  throw new ApiError({
    status: 400,
    code: "scope_reserved",
    title: "Bad Request",
    detail: `'${packageId}' uses the reserved scope '@${scope}', which the platform owns`,
    param: "manifest.name",
  });
}

/**
 * Insert a new package item. `item.id` must be the fully-scoped packageId (e.g. `@scope/name`).
 *
 * `manifest` is REQUIRED — every caller has a real one (author input already
 * validated by the route, a published version snapshot, or the manifest parsed
 * out of a ZIP/bundle). It used to be optional, and the `{version, name}` stub
 * synthesized in its absence was persisted as the draft and then snapshotted
 * verbatim into the immutable `package_versions.manifest` row, where no AFPS
 * schema had ever accepted it.
 *
 * `manifest.type` MUST equal `cfg.type` — see {@link buildStoredManifest},
 * which stamps the stored copy and throws on divergence.
 */
export async function createOrgItem(
  orgId: string,
  item: CreateItemInput,
  cfg: PackageTypeConfig,
  manifest: Record<string, unknown>,
  forkedFrom?: string,
  executor: DbOrTx = db,
): Promise<Package> {
  const now = new Date();
  const packageId = item.id;
  assertPackageScopeNotReserved(packageId);

  const finalManifest = buildStoredManifest(manifest, cfg, item);

  const [row] = await executor
    .insert(packages)
    .values({
      id: packageId,
      orgId,
      homeSpaceId: item.homeSpaceId,
      type: cfg.type,
      source: "local",
      draftManifest: finalManifest,
      draftContent: item.content,
      createdBy: item.createdBy ?? null,
      createdAt: now,
      updatedAt: now,
      forkedFrom: forkedFrom ?? null,
    })
    .onConflictDoNothing({ target: packages.id })
    .returning();

  if (row) return row;
  throw new PackageAlreadyExistsError(packageId);
}

/**
 * Update a package item with optimistic locking. Returns null on version
 * mismatch (409).
 *
 * `executor` lets a caller enlist the update in a transaction it already owns —
 * `mutatePackageDraftFiles` writes this row and the package's ZIP under one
 * advisory lock, and a bare `db` here would run outside both.
 */
export async function updateOrgItem(
  orgId: string,
  id: string,
  payload: {
    manifest: Record<string, unknown>;
    content: string;
  },
  expectedVersion: number,
  executor: DbOrTx = db,
): Promise<Package | null> {
  const rows = await executor
    .update(packages)
    .set({
      draftManifest: payload.manifest,
      draftContent: payload.content,
      updatedAt: new Date(),
      lockVersion: sql`${packages.lockVersion} + 1`,
    })
    .where(
      scopedWhere(packages, {
        orgId,
        extra: [eq(packages.id, id), eq(packages.lockVersion, expectedVersion)],
      }),
    )
    .returning();

  return rows[0] ?? null;
}

/**
 * What the integration index draws beyond the common row: how the integration
 * reaches its service (`source.kind`) and, for a local one, the server it
 * carries (`source.server`: runtime type + entry point). A source that is neither `local` nor `remote` has no MCP
 * backing, which is what `none` states and what the runtime does with it.
 * `authenticated` is false for an integration that declares no `auths` (AFPS §7.2): it binds no
 * connection, so the index has no connection count to draw for it.
 */
function integrationIndexFields(manifest: IntegrationManifest) {
  const server = getLocalServer(manifest);
  return {
    source_kind: sourceKindOrNone(manifest),
    server: server ? { type: server.type, entry_point: server.entry_point } : null,
    authenticated: !isUnauthenticatedIntegration(manifest),
  };
}

/**
 * List the items of a type any of `spaceIds` RUNS — the activation rule, per
 * type — one row per package carrying the spaces it is active in
 * (`activeSpaceIds`), in ONE statement whatever the number of spaces. Ordered
 * newest first, then by package id: no provenance ranks first.
 */
export async function listOrgItems(
  orgId: string,
  cfg: PackageTypeConfig,
  spaceIds: readonly string[],
) {
  if (spaceIds.length === 0) return [];
  // The index lists the active set only ({@link activeInSpaces}, shared with the
  // hints and the run gate); placed-but-off packages live in the space library.
  // `draftContent` is not projected: the mapper never reads it.
  const query = db
    .select({
      id: packages.id,
      spaceIds: activeSpaceIds(),
      orgId: packages.orgId,
      type: packages.type,
      source: packages.source,
      draftManifest: packages.draftManifest,
      createdBy: packages.createdBy,
      createdAt: packages.createdAt,
      updatedAt: packages.updatedAt,
      autoInstalled: packages.autoInstalled,
      forkedFrom: packages.forkedFrom,
      homeSpaceId: packages.homeSpaceId,
      lockVersion: packages.lockVersion,
    })
    .from(packages)
    .$dynamic();
  const dataQuery = activeInSpaces(query, orgId, spaceIds, cfg.type).orderBy(
    desc(packages.createdAt),
    packages.id,
  );

  // The catalog page and the usage counts are independent reads over the same
  // tenant — issued concurrently rather than one after the other.
  const [data, countMap] = await Promise.all([dataQuery, countDependencyEdges(orgId)]);

  return data.map((row) => {
    const m = parseDraftManifest(row.draftManifest);
    return {
      id: row.id,
      orgId: row.orgId,
      space_ids: row.spaceIds,
      name: getPackageDisplayName(row),
      description: m.description ?? null,
      // The two fields an INDEX page needs that a name and a description do not
      // give it: the icon it draws each card with, and the keywords its search
      // box matches on. Read off the SAME rendered manifest as `name` and
      // `description` (`getPackageDisplayName` reads `display_name` from this
      // very column), so a page has no reason to fetch a second, wider route to
      // draw its own list — which is exactly how the Integrations page ended up
      // reading a listing that obeyed no placement rule.
      icon: getPackageIcon(row),
      keywords: Array.isArray(m.keywords)
        ? m.keywords.filter((k): k is string => typeof k === "string")
        : [],
      source: row.source ?? "local",
      created_by: row.createdBy,
      createdAt: toISORequired(row.createdAt),
      updatedAt: toISORequired(row.updatedAt),
      used_by_agents: countMap.get(row.id) ?? 0,
      version: typeof m.version === "string" ? m.version : null,
      auto_installed: row.autoInstalled,
      forked_from: row.forkedFrom ?? null,
      ...(cfg.type === "integration" ? integrationIndexFields(m as IntegrationManifest) : {}),
      // camelCase, and NOT on the wire: the route projects the pair
      // `home_space_id` / `home_writable` through `homeWireForCaller`, which
      // needs the caller's reach and so cannot live in a service.
      homeSpaceId: row.homeSpaceId,
    };
  });
}

/** Get a single item with content and list of agents referencing it. */
export async function getOrgItem(orgId: string, itemId: string, cfg: PackageTypeConfig) {
  const orgFilter = orgOrSystemFilter(orgId);

  const [data] = await db
    .select()
    .from(packages)
    .where(
      and(orgFilter, eq(packages.id, itemId), eq(packages.type, cfg.type), notEphemeralFilter()),
    )
    .limit(1);

  if (!data) return null;

  const dependents = await findDependentPackages(orgId, itemId);

  const m = parseDraftManifest(data.draftManifest);
  return {
    id: data.id,
    orgId: data.orgId,
    // camelCase, and NOT on the wire — see the note in `listOrgItems`.
    homeSpaceId: data.homeSpaceId,
    name: getPackageDisplayName(data),
    icon: getPackageIcon(data),
    description: m.description ?? null,
    content: data.draftContent,
    source: data.source ?? "local",
    created_by: data.createdBy,
    createdAt: toISORequired(data.createdAt),
    updatedAt: toISORequired(data.updatedAt),
    auto_installed: data.autoInstalled,
    version: typeof m.version === "string" ? m.version : null,
    manifest_name: typeof m.name === "string" ? m.name : null,
    manifest: asRecord(data.draftManifest),
    // camelCase and NOT on the wire: it is the draft's `ETag` (`sendPackageDetail`).
    lockVersion: data.lockVersion,
    forked_from: data.forkedFrom ?? null,
    agents: dependents,
  };
}

/** Delete an item. Returns error info if still referenced by other packages. */
export async function deleteOrgItem(
  orgId: string,
  itemId: string,
  cfg: PackageTypeConfig,
): Promise<{
  ok: boolean;
  error?: string;
  dependents?: { id: string; display_name: string }[];
}> {
  const dependents = await findDependentPackages(orgId, itemId);
  if (dependents.length > 0) {
    return { ok: false, error: "IN_USE", dependents };
  }

  await db.transaction(async (tx) => {
    if (cfg.type === "agent") await lockIdleAgent(tx, { orgId }, itemId);
    // Enumerate BEFORE the delete: `ON DELETE CASCADE` on `package_versions`
    // makes every published artifact's key unrecoverable the moment the
    // `packages` row goes. A bare delete followed by a best-effort
    // `deletePackageFiles` would remove only the `library-packages` object and
    // orphan every `agent-packages` version ZIP of the item — a permanent leak
    // on an ordinary user action.
    const jobs = await packageStorageDeletionJobs(tx, orgId, itemId, "package_deleted");

    // Scope delete to non-ephemeral rows only: deleting a shadow package
    // here would cascade-wipe its runs history.
    const deleted = await tx
      .delete(packages)
      .where(
        scopedWhere(packages, {
          orgId,
          extra: [eq(packages.id, itemId), eq(packages.type, cfg.type), notEphemeralFilter()],
        }),
      )
      .returning({ id: packages.id });

    // Enqueue ONLY when the row actually went. The enumeration matches on
    // (org, id) while the delete additionally filters on type and
    // non-ephemeral, so a type mismatch would otherwise queue the deletion of
    // an object whose row is still live.
    if (deleted.length > 0) await enqueueStorageDeletion(tx, jobs);
  });

  return { ok: true };
}
