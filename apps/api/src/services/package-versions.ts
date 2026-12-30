// SPDX-License-Identifier: Apache-2.0

import type { PackageVersionInfoResponse } from "@appstrate/shared-types";
import { eq, and, desc, count, inArray, ne, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, packageVersions, packageDistTags } from "@appstrate/db/schema";
import { logger } from "../lib/logger.ts";
import { ApiError, conflict, invalidRequest } from "../lib/errors.ts";
import {
  uploadPackageZip,
  downloadVersionZip,
  downloadVersionZipForExecution,
  deleteVersionZip,
  buildMinimalZip,
} from "./package-storage.ts";
import { refreshPackageRecord, unzipPackageArchive } from "./package-archive.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { computeIntegrity } from "@appstrate/core/integrity";
import {
  dropRetiredDependencyKeys,
  extractDependencies,
  detectCycle,
  type DepEntry,
} from "@appstrate/core/dependencies";
import { storeVersionDependencies, clearVersionDependencies } from "./package-version-deps.ts";
import { packageVersionDependencies } from "@appstrate/db/schema";
import {
  isValidVersion,
  resolveVersionFromCatalog,
  type CatalogVersion,
  type DistTagEntry,
} from "@appstrate/core/semver";
import { planCreateVersionOutcome, planTagReassignment } from "@appstrate/core/version-policy";

import { parseScopedName } from "@appstrate/core/naming";
import { PACKAGE_CONTENT_ENTRY } from "@appstrate/core/package-files";
import type { PackageType } from "@appstrate/core/validation";
import { zipArtifact } from "@appstrate/core/zip";
import { asRecord, asRecordOrNull } from "@appstrate/core/safe-json";
import {
  checkCompanionFiles,
  companionFilesFromRecord,
  decodeSkillMarkdown,
} from "@appstrate/afps-shared/companion-files";
import { downloadPackageFiles } from "./package-items/storage.ts";
import {
  assertArchiveContentConforms,
  assertManifestConforms,
  storageFolderForType,
} from "./package-items/config.ts";
import { toISO } from "../lib/date-helpers.ts";
import { orgOrSystemFilter } from "../lib/package-helpers.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { enqueueStorageDeletion } from "./storage-deletion.ts";
import { AGENT_PACKAGES_BUCKET, versionZipKey } from "./package-storage-keys.ts";
import { lockPackageVersions, withPackageDraftLock } from "./package-locks.ts";
import { lockIdleAgent } from "./state/runs.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import { toBundleApiError } from "./run-launcher/bundle-error-mapping.ts";

// ─────────────────────────────────────────────
// Version creation
// ─────────────────────────────────────────────

interface CreateVersionParams {
  packageId: string;
  version: string;
  integrity: string;
  artifactSize: number;
  manifest: Record<string, unknown>;
  createdBy: string | null;
  /**
   * Derived dependency index rows (from `extractDependencies`). Inserted in
   * the SAME transaction as the version row so the row and its index commit
   * (or roll back) atomically — never a committed version with a missing or
   * partial index.
   */
  deps?: DepEntry[];
  /**
   * Artifact upload, invoked INSIDE the transaction and ONLY when the outcome
   * is `created` — i.e. strictly after the forward-only/exists decision, while
   * the per-package advisory lock is held. Ordering matters:
   * uploading before the decision would let an `exists` republish overwrite the
   * published bytes while the row kept the old integrity hash (a permanent
   * `bundle_integrity_mismatch` at run time), and let a `rejected` republish
   * clobber-then-delete a perfectly good artifact. An upload failure rolls the
   * version row back, so a committed row always had a successful upload.
   */
  uploadZip?: () => Promise<void>;
}

/** Forward-only decision for `version`. */
async function planVersionCreation(executor: DbOrTx, packageId: string, version: string) {
  const allExisting = await executor
    .select({ version: packageVersions.version })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId));

  const [currentLatest] = await executor
    .select({ version: packageVersions.version })
    .from(packageDistTags)
    .innerJoin(packageVersions, eq(packageDistTags.versionId, packageVersions.id))
    .where(and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.tag, "latest")))
    .limit(1);

  return planCreateVersionOutcome(
    version,
    allExisting.map((v) => v.version),
    currentLatest?.version ?? null,
  );
}

/**
 * The published version that makes the forward-only rule refuse `version`, or
 * `null`. An existing version is not refused: replacing or reusing it is the
 * caller's decision.
 */
export async function findHigherPublishedVersion(
  packageId: string,
  version: string,
): Promise<string | null> {
  const outcome = await planVersionCreation(db, packageId, version);
  return outcome.action === "rejected" && outcome.error === "VERSION_NOT_HIGHER"
    ? outcome.highest
    : null;
}

/** Refuse such a version before the caller writes anything that announces it. */
export async function assertVersionNotLower(packageId: string, version: string): Promise<void> {
  const highest = await findHigherPublishedVersion(packageId, version);
  if (!highest) return;
  throw conflict(
    "version_not_higher",
    `Version ${version} of ${packageId} is lower than the highest published version (${highest})`,
    { packageId },
  );
}

interface PublishedVersion {
  id: number;
  version: string;
  outcome: "created" | "exists";
}

/**
 * Create a new version with semver, integrity, manifest snapshot. Auto-manages
 * "latest" dist-tag.
 *
 * Returns `null` ONLY for the legitimate no-op cases — an invalid semver, a
 * version that already exists (with no row to return), or a forward-only
 * rejection. A genuine DB failure THROWS so callers can distinguish a real
 * error from a benign skip. A returned row carries `outcome` so callers can
 * tell a fresh publish (`created`) from an already-existing version
 * (`exists`) — the latter never touches the stored artifact.
 */
export async function createPackageVersion(
  params: CreateVersionParams,
): Promise<PublishedVersion | null> {
  const { packageId, version, integrity, artifactSize, manifest, createdBy, deps, uploadZip } =
    params;

  if (!isValidVersion(version)) {
    logger.error("Invalid semver version", { packageId, version });
    return null;
  }

  const created = await db.transaction(async (tx) => {
    await lockPackageVersions(tx, packageId);

    const outcome = await planVersionCreation(tx, packageId, version);

    if (outcome.action === "exists") {
      // Published versions are immutable: return the existing row WITHOUT
      // touching the stored artifact. Overwriting the bytes here while keeping
      // the row's integrity hash would corrupt the published version.
      logger.warn("Version already exists", { packageId, version });
      const [existingRow] = await tx
        .select({ id: packageVersions.id, version: packageVersions.version })
        .from(packageVersions)
        .where(and(eq(packageVersions.packageId, packageId), eq(packageVersions.version, version)))
        .limit(1);
      return existingRow ? { ...existingRow, outcome: "exists" as const } : null;
    }
    if (outcome.action === "rejected") {
      logger.warn("Version rejected", {
        packageId,
        version,
        error: outcome.error,
        highest: outcome.error === "VERSION_NOT_HIGHER" ? outcome.highest : undefined,
      });
      return null;
    }

    const [row] = await tx
      .insert(packageVersions)
      .values({ packageId, version, integrity, artifactSize, manifest, createdBy })
      .returning({ id: packageVersions.id, version: packageVersions.version });

    // Derived dependency index — same transaction as the row, so a version is
    // never committed with a missing/partial index.
    if (deps && deps.length > 0) {
      await storeVersionDependencies(row!.id, deps, tx);
    }

    // Auto-manage "latest" dist-tag
    if (outcome.shouldUpdateLatest) {
      await tx
        .insert(packageDistTags)
        .values({ packageId, tag: "latest", versionId: row!.id })
        .onConflictDoUpdate({
          target: [packageDistTags.packageId, packageDistTags.tag],
          set: { versionId: row!.id, updatedAt: new Date() },
        });
    }
    // Upload the artifact only now that the outcome is decided as `created`,
    // still inside the transaction: an upload failure rolls the row back, so
    // a committed row is never left pointing at absent bytes, and a rejected
    // or already-existing version never has its published bytes overwritten.
    // Holding the per-package advisory lock across the upload is the
    // accepted cost — it only serializes publishes of the SAME package.
    if (uploadZip) {
      await uploadZip();
    }

    return { id: row!.id, version: row!.version, outcome: "created" as const };
  });
  if (created?.outcome === "created" && manifest.type === "integration") {
    await settleToolReviews({ packageId });
  }
  return created;
}

// ─────────────────────────────────────────────
// Version queries
// ─────────────────────────────────────────────

/** List all versions for a package, newest first. */
export async function listPackageVersions(packageId: string) {
  const rows = await db
    .select({
      id: packageVersions.id,
      version: packageVersions.version,
      integrity: packageVersions.integrity,
      artifact_size: packageVersions.artifactSize,
      created_by: packageVersions.createdBy,
      createdAt: packageVersions.createdAt,
    })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId))
    .orderBy(desc(packageVersions.createdAt), desc(packageVersions.id));

  return rows.map((r) => ({
    ...r,
    createdAt: toISO(r.createdAt),
  }));
}

/**
 * Get the latest version ID for a package via the "latest" dist-tag. `executor`:
 * read inside the caller's transaction.
 */
export async function getLatestVersionId(
  packageId: string,
  executor: DbOrTx = db,
): Promise<number | null> {
  const [tag] = await executor
    .select({ versionId: packageDistTags.versionId })
    .from(packageDistTags)
    .where(and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.tag, "latest")))
    .limit(1);

  return tag?.versionId ?? null;
}

/** Get the latest version ID + version string + createdAt for dirty-check at run time. */
export async function getLatestVersionInfo(
  packageId: string,
  executor: DbOrTx = db,
): Promise<{ id: number; version: string; createdAt: Date } | null> {
  const versionId = await getLatestVersionId(packageId, executor);
  if (!versionId) return null;

  const [row] = await executor
    .select({
      id: packageVersions.id,
      version: packageVersions.version,
      createdAt: packageVersions.createdAt,
    })
    .from(packageVersions)
    .where(eq(packageVersions.id, versionId))
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    version: row.version,
    createdAt: row.createdAt,
  };
}

/**
 * Exact-version manifest lookup — the light read for run-scoped consumers
 * that need a published manifest WITHOUT the artifact bytes. The run's
 * `version_ref` is a concrete semver stamped at kickoff, so no spec
 * resolution (dist-tag / range) applies here. Returns null when the version
 * row is absent (never published, or deleted after kickoff).
 */
export async function getExactVersionManifest(
  packageId: string,
  version: string,
): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({ manifest: packageVersions.manifest })
    .from(packageVersions)
    .where(and(eq(packageVersions.packageId, packageId), eq(packageVersions.version, version)))
    .limit(1);
  return asRecordOrNull(row?.manifest);
}

/** 3-step version resolution: exact → dist-tag → semver range. */
async function resolveVersion(
  packageId: string,
  query: string,
  executor: DbOrTx = db,
): Promise<number | null> {
  const allVersions: CatalogVersion[] = await executor
    .select({ id: packageVersions.id, version: packageVersions.version })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId));

  const allDistTags: DistTagEntry[] = await executor
    .select({ tag: packageDistTags.tag, versionId: packageDistTags.versionId })
    .from(packageDistTags)
    .where(eq(packageDistTags.packageId, packageId));

  return resolveVersionFromCatalog(query, allVersions, allDistTags);
}

/**
 * The published version a pin selects of each of `ids`, packages of `type`, their versions and tags
 * loaded once. Only the selected manifests need loading ({@link getVersionManifests}).
 */
export async function publishedVersionSelector(
  type: PackageType,
  ids: readonly string[],
  orgId: string,
  executor: DbOrTx = db,
) {
  const [versions, tags] = await Promise.all([
    executor
      .select({
        packageId: packages.id,
        id: packageVersions.id,
        version: packageVersions.version,
      })
      .from(packageVersions)
      .innerJoin(packages, eq(packages.id, packageVersions.packageId))
      .where(and(inArray(packages.id, [...ids]), orgOrSystemFilter(orgId), eq(packages.type, type)))
      .orderBy(desc(packageVersions.createdAt)),
    executor
      .select({
        packageId: packages.id,
        tag: packageDistTags.tag,
        versionId: packageDistTags.versionId,
      })
      .from(packageDistTags)
      .innerJoin(packages, eq(packages.id, packageDistTags.packageId))
      .where(and(inArray(packages.id, [...ids]), orgOrSystemFilter(orgId))),
  ]);
  const versionsByPackage = Map.groupBy(versions, (row) => row.packageId);
  const tagsByPackage = Map.groupBy(tags, (row) => row.packageId);
  return (packageId: string, pin?: string | null) => {
    const available = versionsByPackage.get(packageId);
    if (!available) return { ok: false, reason: "no_published_version" } as const;
    const id = resolveVersionFromCatalog(
      pin?.trim() || "latest",
      available,
      tagsByPackage.get(packageId) ?? [],
    );
    return id === null
      ? ({ ok: false, reason: "unsatisfiable_pin" } as const)
      : ({ ok: true, id } as const);
  };
}

/** Get a version row suitable for download (via 3-step resolution). Returns null if not found. */
export async function getVersionForDownload(
  packageId: string,
  versionSpec: string,
): Promise<{
  id: number;
  version: string;
  integrity: string;
  artifactSize: number;
} | null> {
  const versionId = await resolveVersion(packageId, versionSpec);
  if (!versionId) return null;

  const [row] = await db
    .select({
      id: packageVersions.id,
      version: packageVersions.version,
      integrity: packageVersions.integrity,
      artifactSize: packageVersions.artifactSize,
    })
    .from(packageVersions)
    .where(eq(packageVersions.id, versionId))
    .limit(1);

  return row ?? null;
}

// ─────────────────────────────────────────────
// Version detail
// ─────────────────────────────────────────────

export interface VersionDetail {
  id: number;
  version: string;
  manifest: Record<string, unknown>;
  content: Record<string, Uint8Array> | null;
  integrity: string;
  artifactSize: number;
  createdAt: string | null;
}

/**
 * Resolve a version query and return full version data including the files of its ZIP.
 * Returns null if the version cannot be resolved. See {@link readVersionArchive} for `content`.
 */
export async function getVersionDetail(
  packageId: string,
  versionSpec: string,
  executor: DbOrTx = db,
): Promise<VersionDetail | null> {
  const row = await getVersionRow(packageId, versionSpec, executor);
  if (!row) return null;
  return { ...row, content: await readVersionArchive(packageId, row.version) };
}

/** A version's catalog row — {@link getVersionDetail} without reading its archive. */
export async function getVersionRow(
  packageId: string,
  versionSpec: string,
  executor: DbOrTx = db,
): Promise<Omit<VersionDetail, "content"> | null> {
  const versionId = await resolveVersion(packageId, versionSpec, executor);
  if (!versionId) return null;

  const [row] = await executor
    .select({
      id: packageVersions.id,
      version: packageVersions.version,
      manifest: packageVersions.manifest,
      integrity: packageVersions.integrity,
      artifactSize: packageVersions.artifactSize,
      createdAt: packageVersions.createdAt,
    })
    .from(packageVersions)
    .where(eq(packageVersions.id, versionId))
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    version: row.version,
    manifest: asRecord(row.manifest),
    integrity: row.integrity,
    artifactSize: row.artifactSize,
    createdAt: toISO(row.createdAt),
  };
}

/** The manifests of `versionIds` (ids of `package_versions`), in one query. */
export async function getVersionManifests(
  versionIds: readonly number[],
): Promise<Map<number, Record<string, unknown>>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .select({ id: packageVersions.id, manifest: packageVersions.manifest })
    .from(packageVersions)
    .where(inArray(packageVersions.id, [...versionIds]));
  return new Map(rows.map((row) => [row.id, asRecord(row.manifest)]));
}

/**
 * A published version's files: null when the object is absent or will not unzip — a
 * reader that needs the bytes goes through {@link requirePublishedArchive}. Storage errors
 * propagate; bundle-layer refusals (the signature gate of an execution read) are coded.
 */
export async function readVersionArchive(
  packageId: string,
  version: string,
  /** For execution the caller pins the stored bytes to the resolved row and applies the signature policy. */
  execution?: { integrity: string },
): Promise<Record<string, Uint8Array> | null> {
  let zipBuffer: Buffer | null;
  try {
    zipBuffer = execution
      ? await downloadVersionZipForExecution(packageId, version, execution.integrity)
      : await downloadVersionZip(packageId, version);
  } catch (err) {
    throw toBundleApiError(err) ?? err;
  }
  if (!zipBuffer) return null;
  try {
    return unzipPackageArchive(zipBuffer);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.warn("Failed to extract ZIP for version detail", {
      packageId,
      version,
      error: getErrorMessage(err),
    });
    return null;
  }
}

/**
 * `422 version_artifact_unavailable`: a version that EXISTS but whose bytes cannot be
 * read — a broken artifact, never a missing version. The only place this refusal is
 * built, so the one place it is logged for ops.
 */
export function versionArtifactUnavailable(
  packageId: string,
  version: string,
  what = "archive",
): ApiError {
  logger.warn("Published version artifact unavailable", { packageId, version, what });
  return new ApiError({
    status: 422,
    code: "version_artifact_unavailable",
    title: "Version Artifact Unavailable",
    detail: `Published '${packageId}@${version}' has no readable ${what}`,
  });
}

/**
 * The archive of a published version, or {@link versionArtifactUnavailable} when it is
 * unreadable or lacks its type's REQUIRED content entry (`PACKAGE_CONTENT_ENTRY`).
 * `entry` is that entry's bytes; `undefined` when the optional one is absent.
 */
export function requirePublishedArchive(
  type: PackageType,
  packageId: string,
  detail: Pick<VersionDetail, "version" | "content">,
): { files: Record<string, Uint8Array>; entry: Uint8Array | undefined } {
  if (detail.content === null) throw versionArtifactUnavailable(packageId, detail.version);
  const spec = PACKAGE_CONTENT_ENTRY[type];
  const entry = detail.content[spec.path];
  if (spec.required && !entry) {
    throw versionArtifactUnavailable(packageId, detail.version, `'${spec.path}' in its archive`);
  }
  return { files: detail.content, entry };
}

/**
 * The decoded `prompt.md` of a published agent version, via {@link requirePublishedArchive},
 * which refuses a version without one (`prompt.md` is required for an agent).
 */
export function requirePublishedPrompt(
  packageId: string,
  detail: Pick<VersionDetail, "version" | "content">,
): string {
  return new TextDecoder().decode(requirePublishedArchive("agent", packageId, detail).entry);
}

/** {@link loadPublishedDefinition}'s projection — `getOrgItem`'s fields, from a snapshot. */
export interface PublishedDefinition {
  name: string;
  description: string | null;
  version: string | null;
  manifest_name: string | null;
  manifest: Record<string, unknown>;
  content: string;
}

/**
 * The manifest-derived half of a package detail, read from a PUBLISHED
 * snapshot instead of the draft columns — `getOrgItem`'s projection applied to
 * a version's own manifest and archive, so the two halves of a detail response
 * never come from two different definitions. `null` when `spec` resolves to no
 * version.
 *
 * The manifest is the `package_versions.manifest` column: authoritative, one
 * DB read, and immune to an archive that will not open. The CONTENT is the
 * archive entry this type is authored around ({@link PACKAGE_CONTENT_ENTRY}),
 * and the fallback below is the exact inverse of `applyDraftOverlay`: an
 * `integration` published without its optional `INTEGRATION.md` stores the
 * manifest TEXT in `draft_content`, so the published projection reproduces that
 * rather than handing back a `null` the editor would render as an empty file.
 *
 * That fallback stands only for an entry missing from an archive that opened:
 * an unreadable archive, or one without a REQUIRED entry, is refused by
 * {@link requirePublishedArchive} — the same 422 the run and restore paths answer.
 */
export async function loadPublishedDefinition(
  type: PackageType,
  packageId: string,
  spec: string,
  executor?: DbOrTx,
): Promise<PublishedDefinition | null> {
  const detail = await getVersionDetail(packageId, spec, executor);
  if (!detail) return null;
  const m = asRecord(detail.manifest);
  const { entry } = requirePublishedArchive(type, packageId, detail);
  return {
    // Same projection `getOrgItem` runs over the draft manifest, field for
    // field: a reader must not be able to tell which definition answered by
    // the SHAPE of what came back.
    name: typeof m.display_name === "string" ? m.display_name : packageId,
    description: typeof m.description === "string" ? m.description : null,
    version: typeof m.version === "string" ? m.version : null,
    manifest_name: typeof m.name === "string" ? m.name : null,
    manifest: m,
    content: entry ? decodeSkillMarkdown(entry) : JSON.stringify(m, null, 2),
  };
}

/** Count the number of published versions for a package. */
export async function getVersionCount(packageId: string): Promise<number> {
  const [row] = await db
    .select({ count: count() })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId));
  return row?.count ?? 0;
}

// ─────────────────────────────────────────────
// Delete version
// ─────────────────────────────────────────────

/** Permanently delete a version. Reassigns dist-tags, then removes the DB row and storage artifact. */
export async function deletePackageVersion(
  pkg: { id: string; orgId: string; type: PackageType },
  version: string,
): Promise<boolean> {
  const packageId = pkg.id;
  const deleted = await db.transaction(async (tx) => {
    await lockPackageVersions(tx, packageId);
    if (pkg.type === "agent") await lockIdleAgent(tx, { orgId: pkg.orgId }, packageId);

    // Find the version row
    const [row] = await tx
      .select({ id: packageVersions.id })
      .from(packageVersions)
      .where(and(eq(packageVersions.packageId, packageId), eq(packageVersions.version, version)))
      .limit(1)
      .for("update");

    if (!row) return false;

    // Reassign dist-tags that point to this version before deleting
    const affectedTags = await tx
      .select({ tag: packageDistTags.tag })
      .from(packageDistTags)
      .where(and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.versionId, row.id)));

    if (affectedTags.length > 0) {
      const candidates = await tx
        .select({ id: packageVersions.id, version: packageVersions.version })
        .from(packageVersions)
        .where(and(eq(packageVersions.packageId, packageId), ne(packageVersions.id, row.id)));
      const instructions = planTagReassignment(affectedTags, candidates);

      for (const instr of instructions) {
        if (instr.action === "reassign") {
          await tx
            .update(packageDistTags)
            .set({ versionId: instr.newVersionId, updatedAt: new Date() })
            .where(
              and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.tag, instr.tag)),
            );
        } else {
          await tx
            .delete(packageDistTags)
            .where(
              and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.tag, instr.tag)),
            );
        }
      }
    }

    // Delete the version row (CASCADE removes packageVersionDependencies)
    await tx.delete(packageVersions).where(eq(packageVersions.id, row.id));

    // Purge the artifact through the transactional outbox, IN THIS TRANSACTION
    // — was a best-effort `deleteVersionZip` after commit, whose failure (or a
    // crash in the window) silently orphaned the ZIP forever. The outbox row
    // commits atomically with the row delete, so the worker retries the
    // idempotent physical delete until it succeeds.
    await enqueueStorageDeletion(tx, {
      bucket: AGENT_PACKAGES_BUCKET,
      storageKey: versionZipKey(packageId, version),
      reason: "version_deleted",
    });

    return true;
  });

  if (deleted) {
    logger.info("Deleted package version", { packageId, version });
    if (pkg.type === "integration") await settleToolReviews({ packageId });
  }

  return deleted;
}

// ─────────────────────────────────────────────
// Dist-tags
// ─────────────────────────────────────────────

async function listDistTags(packageId: string): Promise<{ tag: string; version: string }[]> {
  return db
    .select({ tag: packageDistTags.tag, version: packageVersions.version })
    .from(packageDistTags)
    .innerJoin(packageVersions, eq(packageDistTags.versionId, packageVersions.id))
    .where(eq(packageDistTags.packageId, packageId));
}

/** Get the dist-tag names that point to a specific version. */
export async function getMatchingDistTags(packageId: string, version: string): Promise<string[]> {
  const distTags = await listDistTags(packageId);
  return distTags.filter((dt) => dt.version === version).map((dt) => dt.tag);
}

/** Return the latest published version and the current active version from the manifest. */
export async function getVersionInfo(
  packageId: string,
  orgId: string,
): Promise<PackageVersionInfoResponse> {
  const [[pkg], [latestTag]] = await Promise.all([
    db
      .select({ draftManifest: packages.draftManifest })
      .from(packages)
      .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)))
      .limit(1),
    db
      .select({ versionId: packageDistTags.versionId })
      .from(packageDistTags)
      .where(and(eq(packageDistTags.packageId, packageId), eq(packageDistTags.tag, "latest")))
      .limit(1),
  ]);

  const draftManifest = asRecordOrNull(pkg?.draftManifest);
  const activeVersion = typeof draftManifest?.version === "string" ? draftManifest.version : null;

  let latestPublishedVersion: string | null = null;
  if (latestTag) {
    const [row] = await db
      .select({ version: packageVersions.version })
      .from(packageVersions)
      .where(eq(packageVersions.id, latestTag.versionId))
      .limit(1);
    latestPublishedVersion = row?.version ?? null;
  }

  return { latest_published_version: latestPublishedVersion, active_version: activeVersion };
}

// ─────────────────────────────────────────────
// Unpublished changes detection
// ─────────────────────────────────────────────

/** Whether the active draft has changes not yet archived as a version. */
export function computeHasUnpublishedChanges(
  source: string,
  versionCount: number,
  updatedAt: Date | null,
  latestVersionDate: Date | null,
): boolean {
  if (source === "system") return false;
  if (versionCount === 0) return true;
  if (!latestVersionDate) return false;
  return (updatedAt ?? new Date()) > latestVersionDate;
}

// ─────────────────────────────────────────────
// Draft → version helpers
// ─────────────────────────────────────────────

/** Get the createdAt of the latest version for a package. Returns null if no versions exist. */
export async function getLatestVersionCreatedAt(packageId: string): Promise<Date | null> {
  const [row] = await db
    .select({ createdAt: packageVersions.createdAt })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId))
    .orderBy(desc(packageVersions.createdAt))
    .limit(1);
  return row?.createdAt ?? null;
}

/** Get the integrity hash of the latest version. Returns null if no versions exist. */
async function getLatestVersionIntegrity(packageId: string): Promise<string | null> {
  const [row] = await db
    .select({ integrity: packageVersions.integrity })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, packageId))
    .orderBy(desc(packageVersions.createdAt))
    .limit(1);
  return row?.integrity ?? null;
}

type CreateVersionError = "invalid_version" | "invalid_bundle" | "no_changes" | "version_exists";
type CreateVersionResult =
  | { ok: true; id: number; version: string }
  | { ok: false; error: CreateVersionError; detail?: string };

/** Create an immutable version snapshot from the current draft (packages table).
 *  Uses manifest.version as-is — no auto-bump. Returns `ok: false` if version is missing,
 *  invalid, fails forward-only validation, or content is identical to the latest version.
 *  A draft whose content changed but whose version was not bumped yields `version_exists`
 *  (published versions are immutable — the old silent-success path overwrote the stored
 *  bytes while keeping the stale integrity row). */
export async function createVersionFromDraft(params: {
  packageId: string;
  orgId: string;
  userId: string;
  version?: string;
  /**
   * Asserts the draft version the caller read (the route's `If-Match`) against
   * the snapshot taken under the draft lock; when it throws, nothing is cut.
   */
  assertVersion?: (current: number) => void;
  /** Context-dependent publish gates must validate the captured manifest. */
  validateManifest?: (manifest: Record<string, unknown>, type: PackageType) => Promise<unknown>;
}): Promise<CreateVersionResult> {
  const { packageId, orgId, userId } = params;

  // Capture both stores while saves/imports/restores are excluded. Release the
  // lock before context-dependent validation and immutable-version creation:
  // those use their own DB connections, and must never nest under this lock.
  const snapshot = await withPackageDraftLock(packageId, async (tx) => {
    const [pkg] = await tx
      .select({
        draftManifest: packages.draftManifest,
        draftContent: packages.draftContent,
        type: packages.type,
        lockVersion: packages.lockVersion,
      })
      .from(packages)
      .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)))
      .limit(1);
    if (!pkg) return null;
    const storedFiles = await downloadPackageFiles(
      storageFolderForType(pkg.type),
      orgId,
      packageId,
    );
    return { pkg, storedFiles };
  });
  if (!snapshot) return { ok: false, error: "invalid_version" };
  const { pkg, storedFiles } = snapshot;
  params.assertVersion?.(pkg.lockVersion);

  const baseManifest = dropRetiredDependencyKeys(asRecord(pkg.draftManifest));
  const content = (pkg.draftContent ?? "") as string;

  // Use override version if provided, otherwise use manifest version
  const version =
    params.version ?? (typeof baseManifest.version === "string" ? baseManifest.version : undefined);

  if (!version || !isValidVersion(version)) return { ok: false, error: "invalid_version" };

  const manifest = { ...baseManifest, version };

  // The draft manifest is the single source of truth for dependencies
  // (skills / integrations) — the editor maintains them
  // directly. Published dependencies are read from this normalized manifest,
  // including extension keys. The
  // transitive skill closure and version resolution happen at bundle time
  // (`buildBundleFromCatalog`), and the derived per-version dependency index
  // is rebuilt downstream from this manifest via `extractDependencies`.
  const parsed = typeof baseManifest.name === "string" ? parseScopedName(baseManifest.name) : null;
  const finalManifest: Record<string, unknown> = parsed
    ? { ...manifest, name: `@${parsed.scope}/${parsed.name}`, version }
    : manifest;

  await params.validateManifest?.(finalManifest, pkg.type);

  // Build ZIP depending on package type. A function of the manifest, because
  // the duplicate-content check below freezes the same draft a second time
  // under a different `version`.
  const buildArtifact = (
    frozenManifest: Record<string, unknown>,
  ): { zip: Buffer; entries?: Record<string, Uint8Array> } => {
    if (pkg.type === "agent") {
      if (storedFiles) {
        const entries: Record<string, Uint8Array> = { ...storedFiles };
        entries["manifest.json"] = new TextEncoder().encode(
          JSON.stringify(frozenManifest, null, 2),
        );
        entries["prompt.md"] = new TextEncoder().encode(content);
        refreshPackageRecord(entries, storedFiles);
        return { zip: Buffer.from(zipArtifact(entries, 6)) };
      }
      // Locally-created agents have no stored files — minimal ZIP is correct
      return { zip: buildMinimalZip(frozenManifest, content) };
    }
    // pkg.type === "skill" | "integration" — both bundle their stored files
    // (skill content / integration manifest + server payload) plus the
    // rewritten manifest, from their respective storage folder. The folder
    // MUST come from `storageFolderForType` — the single mapping the upload
    // path (`routes/packages.ts`), the deletion outbox and the orphan scanner
    // all use.
    if (!storedFiles) {
      throw new Error(
        `Cannot create version for ${packageId}: package files not found in storage. Re-upload the package before creating a version.`,
      );
    }
    const entries: Record<string, Uint8Array> = { ...storedFiles };
    entries["manifest.json"] = new TextEncoder().encode(JSON.stringify(frozenManifest, null, 2));
    refreshPackageRecord(entries, storedFiles);
    return { zip: Buffer.from(zipArtifact(entries, 6)), entries };
  };
  const { zip: zipBuffer, entries: frozenEntries } = buildArtifact(finalManifest);

  // The bytes that ACTUALLY get frozen: the artifact's content entry comes from
  // STORAGE, and `packages.draft_content` is a second copy that can drift.
  // An agent's are the row's, manifest and prompt.
  if (frozenEntries) assertArchiveContentConforms(pkg.type, frozenEntries, "content");
  else assertManifestConforms(pkg.type, finalManifest);

  // A schema-valid local integration draft can still point at a server payload
  // file that is absent from the stored tree. Check the exact bytes about to
  // become immutable, so publish enforces the same executable-archive
  // invariant as create and import (`LOCAL_SERVER_MISSING_ENTRY_POINT`).
  if (pkg.type === "integration" && frozenEntries) {
    const violation = checkCompanionFiles(finalManifest, companionFilesFromRecord(frozenEntries));
    if (violation) return { ok: false, error: "invalid_bundle", detail: violation.message };
  }

  // Check for duplicate content — reject if identical to the latest version.
  // An OVERRIDE is a number the publish surface picks for a draft still at
  // the published version (the dialog's bump, `packages publish --bump`); it
  // is not a change, so the draft is compared under its OWN version. A
  // version the author wrote into the manifest is compared as is: promoting
  // `1.0.0-rc.1` to `1.0.0`, or deliberately re-cutting content, is theirs.
  const ownVersion = baseManifest.version;
  const comparable =
    params.version !== undefined && params.version !== ownVersion
      ? buildArtifact({ ...finalManifest, version: ownVersion }).zip
      : zipBuffer;
  const newIntegrity = computeIntegrity(new Uint8Array(comparable));
  const latestIntegrity = await getLatestVersionIntegrity(packageId);
  if (latestIntegrity && newIntegrity === latestIntegrity) {
    // The draft IS the latest version (a revert, a save of identical bytes):
    // clear the marker, so neither the dashboard nor the CLI keeps offering a
    // publish that can only answer `no_changes`.
    await withPackageDraftLock(packageId, (tx) =>
      settleDraftAgainstLatest(tx, packageId, orgId, pkg.lockVersion),
    );
    return { ok: false, error: "no_changes" };
  }

  const result = await createVersionAndUpload({
    packageId,
    version,
    createdBy: userId,
    zipBuffer,
    manifest: finalManifest,
  });
  if (!result) return { ok: false, error: "invalid_version" };
  // Same version, different content (the identical-content case returned
  // `no_changes` above): refuse loudly instead of silently keeping the old
  // artifact — the caller must bump the version to publish the new content.
  if (result.outcome === "exists") return { ok: false, error: "version_exists" };

  await finalizeDraftPublication({
    packageId,
    orgId,
    lockVersion: pkg.lockVersion,
    versionId: result.id,
    manifest: params.version && params.version !== baseManifest.version ? finalManifest : undefined,
  });
  return { ok: true, id: result.id, version: result.version };
}

/**
 * The draft's unpublished-changes marker (`updatedAt` against the latest
 * version's `createdAt`), settled for a snapshot captured at `lockVersion`: the
 * latest version holds that snapshot, so the draft is clean — unless a save
 * landed since (the lock moved), which stays dirty even when it preceded the
 * version's creation timestamp.
 */
async function settleDraftAgainstLatest(
  tx: Parameters<Parameters<typeof withPackageDraftLock>[1]>[0],
  packageId: string,
  orgId: string,
  lockVersion: number,
): Promise<void> {
  const publishedAt = sql`(
    SELECT MAX(${packageVersions.createdAt}) FROM ${packageVersions}
    WHERE ${packageVersions.packageId} = ${packageId}
  )`;
  await tx
    .update(packages)
    .set({
      updatedAt: sql`CASE WHEN ${packages.lockVersion} = ${lockVersion}
        THEN LEAST(${packages.updatedAt}, ${publishedAt})
        ELSE GREATEST(${packages.updatedAt}, ${publishedAt} + interval '1 millisecond') END`,
    })
    .where(and(eq(packages.id, packageId), eq(packages.orgId, orgId)));
}

/** Reconcile a published snapshot with the draft without hiding concurrent edits. */
export async function finalizeDraftPublication(params: {
  packageId: string;
  orgId: string;
  lockVersion: number;
  versionId: number;
  /** A published version override, applied only while the captured draft is current. */
  manifest?: Record<string, unknown>;
}): Promise<void> {
  const { packageId, orgId, lockVersion, versionId, manifest } = params;
  await withPackageDraftLock(packageId, async (tx) => {
    const [latest] = await tx
      .select({ id: packageVersions.id })
      .from(packageVersions)
      .where(eq(packageVersions.packageId, packageId))
      .orderBy(desc(packageVersions.id))
      .limit(1);
    // Version inserts serialize per package. An older publish must not undo
    // the draft state finalized by a later one.
    if (latest?.id !== versionId) return;

    await settleDraftAgainstLatest(tx, packageId, orgId, lockVersion);

    // Reflect an override only in the unchanged draft, after successful publish.
    // Advance its editor token, but not updatedAt: this change is already published.
    if (manifest) {
      await tx
        .update(packages)
        .set({
          draftManifest: manifest,
          lockVersion: sql`${packages.lockVersion} + 1`,
        })
        .where(
          and(
            eq(packages.id, packageId),
            eq(packages.orgId, orgId),
            eq(packages.lockVersion, lockVersion),
          ),
        );
    }
  });
}

// ─────────────────────────────────────────────
// Replace existing version content
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
// AFPS §4.3 — circular dependency detection
// ─────────────────────────────────────────────

/**
 * Resolver for {@link detectCycle}: returns the direct dependencies of the
 * latest published version of `@scope/name` from its `package_version_dependencies`
 * rows (the derived index — a per-version projection of `manifest.dependencies`,
 * direct deps only; {@link detectCycle} walks the graph transitively by calling
 * this resolver per node). Used at publish time to reject cycles before
 * persistence.
 */
async function resolvePublishedDeps(scope: string, name: string): Promise<DepEntry[]> {
  const packageId = `${scope}/${name}`;
  const versionId = await getLatestVersionId(packageId);
  if (!versionId) return [];
  const rows = await db
    .select({
      depScope: packageVersionDependencies.depScope,
      depName: packageVersionDependencies.depName,
      depType: packageVersionDependencies.depType,
      versionRange: packageVersionDependencies.versionRange,
    })
    .from(packageVersionDependencies)
    .where(eq(packageVersionDependencies.versionId, versionId));
  return rows.map((r) => ({
    depScope: r.depScope,
    depName: r.depName,
    depType: r.depType as DepEntry["depType"],
    versionRange: r.versionRange,
  }));
}

/**
 * Walk the dep graph rooted at `packageId` with `directDeps`, rejecting any
 * cycle with a 400 carrying the cycle path. Wraps
 * {@link detectCycle} for the publish path; the self-dep fast-path (a package
 * declaring itself in its own deps) is handled by `detectCycle` directly.
 */
async function assertNoCycle(packageId: string, directDeps: DepEntry[]): Promise<void> {
  // AFPS §4.3 — circular dependency detection.
  const result = await detectCycle(packageId, directDeps, resolvePublishedDeps);
  if (result.hasCycle) {
    const path = result.cyclePath?.join(" → ") ?? packageId;
    throw invalidRequest(`Circular dependency detected: ${path}`, "dependencies");
  }
}

/** Replace the content of an existing version (integrity, artifactSize, manifest) and re-upload ZIP. */
export async function replaceVersionContent(params: {
  packageId: string;
  version: string;
  zipBuffer: Buffer;
  manifest: Record<string, unknown>;
}): Promise<void> {
  const { packageId, version, zipBuffer, manifest } = params;
  const integrity = computeIntegrity(new Uint8Array(zipBuffer));
  const artifactSize = zipBuffer.byteLength;

  // Validate dep shape + reject cycles BEFORE uploading or mutating DB so a
  // bad manifest can't leave a partial side-effect (uploaded ZIP, stale row).
  // `extractDependencies` itself rejects invalid scoped names and invalid
  // semver ranges (invalid ranges are rejected upstream here).
  const deps = extractDependencies(manifest);
  await assertNoCycle(packageId, deps);

  // Bail before touching storage when the version row doesn't exist: uploading
  // first would let a bad `version` write the artifact of a version nobody
  // has, or race a concurrent publish.
  const [existingRow] = await db
    .select({ id: packageVersions.id })
    .from(packageVersions)
    .where(and(eq(packageVersions.packageId, packageId), eq(packageVersions.version, version)))
    .limit(1);
  if (!existingRow) {
    logger.warn("replaceVersionContent: version row not found", { packageId, version });
    return;
  }

  // Upload ZIP first to avoid integrity mismatch if upload fails after DB update
  await uploadPackageZip(packageId, version, zipBuffer);

  // Row update + dependency-index rewrite in one transaction, so the manifest
  // snapshot and its derived index can never diverge on a partial failure.
  // Invalid ranges are rejected upstream by `extractDependencies`.
  const found = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(packageVersions)
      .set({ integrity, artifactSize, manifest })
      .where(and(eq(packageVersions.packageId, packageId), eq(packageVersions.version, version)))
      .returning({ id: packageVersions.id });

    if (!row) return false;

    await clearVersionDependencies(row.id, tx);
    if (deps.length > 0) {
      await storeVersionDependencies(row.id, deps, tx);
    }
    return true;
  });

  if (!found) {
    logger.warn("replaceVersionContent: version row not found", { packageId, version });
    return;
  }

  logger.info("Replaced version content", { packageId, version, integrity });
  if (manifest.type === "integration") await settleToolReviews({ packageId });
}

// ─────────────────────────────────────────────
// Convenience: create version + upload ZIP
// ─────────────────────────────────────────────

/** Create a version snapshot and upload the ZIP to Storage in one call.
 *
 *  The upload happens INSIDE `createPackageVersion`'s transaction, strictly
 *  after the forward-only/exists decision: an `exists` or `rejected`
 *  outcome never touches storage, so a republish of an existing version
 *  cannot overwrite published bytes (leaving the row's stale integrity hash to
 *  fail every subsequent run) or delete a good artifact. */
export async function createVersionAndUpload(params: {
  packageId: string;
  version: string;
  createdBy: string | null;
  zipBuffer: Buffer;
  manifest: Record<string, unknown>;
}): Promise<PublishedVersion | null> {
  const { packageId, version, createdBy, zipBuffer, manifest } = params;

  const integrity = computeIntegrity(new Uint8Array(zipBuffer));
  const artifactSize = zipBuffer.byteLength;

  // Validate dep shape + reject cycles BEFORE uploading or persisting the
  // version row. `extractDependencies` rejects invalid scoped names and
  // invalid semver ranges (invalid ranges are rejected upstream
  // here, so the throw propagates and no ZIP / row is created).
  const deps = extractDependencies(manifest);
  await assertNoCycle(packageId, deps);

  let created: PublishedVersion | null;
  try {
    // The version row + its derived dependency index commit atomically inside
    // createPackageVersion's transaction; the artifact upload runs in there
    // too, only on a `created` outcome, so row and bytes commit together.
    created = await createPackageVersion({
      packageId,
      version,
      integrity,
      artifactSize,
      manifest,
      createdBy,
      deps,
      uploadZip: () => uploadPackageZip(packageId, version, zipBuffer),
    });
  } catch (err) {
    // The transaction rolled back. If the upload itself went through (or
    // partially) before a later step failed, the bytes sit at a path no
    // version row references. Best-effort cleanup, which keeps the artifact
    // when a row does exist for this version: it is then the published one,
    // from an earlier or a concurrent publish, and must not be deleted.
    await deleteVersionZip(packageId, version);
    throw err;
  }
  return created;
}
