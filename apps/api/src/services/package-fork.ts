// SPDX-License-Identifier: Apache-2.0

import { dropRetiredDependencyKeys } from "@appstrate/core/dependencies";
import { parseScopedName, isOwnedByOrg } from "@appstrate/core/naming";
import { validateManifest, type PackageType } from "@appstrate/core/validation";
import { logger } from "../lib/logger.ts";

import { zipArtifact } from "@appstrate/core/zip";
import { PACKAGE_CONTENT_ENTRY } from "@appstrate/core/package-files";
import { getPackageById, createOrgItem } from "./package-items/crud.ts";
import { uploadPackageFiles } from "./package-items/storage.ts";
import { withoutAppstrateTools } from "./appstrate-tools-import.ts";
import { withPackageDraftLock } from "./package-locks.ts";
import {
  CONFIG_BY_TYPE,
  assertManifestConforms,
  type PackageTypeConfig,
} from "./package-items/config.ts";

import {
  getLatestVersionId,
  createVersionAndUpload,
  versionArtifactUnavailable,
} from "./package-versions.ts";
import { downloadVersionZip } from "./package-storage.ts";
import { assistantOwner } from "./assistant/lock.ts";
import { readDraftSnapshot } from "./package-files.ts";
import { refreshPackageRecord, unzipPackageArchive } from "./package-archive.ts";
import { db } from "@appstrate/db/client";
import { packageVersions } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import { asRecord } from "@appstrate/core/safe-json";

interface ForkResult {
  packageId: string;
  type: string;
  forked_from: string;
}

type ForkError =
  | { code: "ALREADY_OWNED" }
  /** A copy of one's assistant takes no name from it: its slug is drawn at random. */
  | { code: "NAME_REQUIRED" }
  | { code: "NOT_FOUND" }
  | { code: "NAME_COLLISION"; existingId: string }
  | { code: "UNKNOWN_TYPE"; type: string }
  | { code: "NO_PUBLISHED_VERSION" };

/** What a fork copies. */
interface ForkSource {
  /** As a refusal or a log line names it. */
  label: string;
  version: string;
  manifest: Record<string, unknown>;
  files: Record<string, Uint8Array>;
}

/**
 * Copies a package into `homeSpaceId`: the latest published version of one the organization does
 * not own, or the draft of the caller's own assistant, which has no version. Never what a package
 * accumulates beside its files (memory, conversations, schedules, settings).
 */
export async function forkPackage(
  orgId: string,
  orgSlug: string,
  sourcePackageId: string,
  /** The destination space — the fork's home, whatever the source's was. */
  homeSpaceId: string,
  userId?: string,
  customName?: string,
): Promise<ForkResult | ForkError> {
  const owner = await assistantOwner(sourcePackageId);
  if (owner !== null && owner !== userId) return { code: "NOT_FOUND" };
  if (owner === null && isOwnedByOrg(sourcePackageId, orgSlug)) {
    return { code: "ALREADY_OWNED" };
  }

  const parsed = parseScopedName(sourcePackageId);
  if (!parsed) return { code: "NOT_FOUND" };

  // Read the package row directly — `packages.type` already holds the type,
  // so there's no need to probe each CONFIG_BY_TYPE candidate.
  const raw = await getPackageById(sourcePackageId);
  if (!raw) return { code: "NOT_FOUND" };

  // Cross-org fork of a PUBLISHED package is an intended feature (the "fork a
  // package into your org" flow). The HTTP boundary first verifies live source-org
  // membership and source read access; a published version alone grants no visibility.
  const cfg = CONFIG_BY_TYPE[raw.type as PackageType];
  if (!cfg) return { code: "UNKNOWN_TYPE", type: raw.type };

  const ownAssistant = owner !== null && raw.orgId === orgId;
  if (ownAssistant && !customName) return { code: "NAME_REQUIRED" };
  const source =
    ownAssistant && customName
      ? await draftSource({ id: raw.id, type: cfg.type, orgId }, customName)
      : await publishedSource(sourcePackageId);
  if (!source) return { code: "NO_PUBLISHED_VERSION" };

  return copySource(
    orgId,
    orgSlug,
    sourcePackageId,
    source,
    customName ?? parsed.name,
    cfg,
    homeSpaceId,
    userId,
  );
}

/** The caller's own assistant, as it stands, shown as `name`: a team's list holds no « My assistant ». */
async function draftSource(
  pkg: Parameters<typeof readDraftSnapshot>[0],
  name: string,
): Promise<ForkSource> {
  const { files, draftManifest } = await readDraftSnapshot(pkg);
  const manifest: Record<string, unknown> = { ...asRecord(draftManifest), display_name: name };
  return { label: "Draft", version: String(manifest.version), manifest, files };
}

async function publishedSource(packageId: string): Promise<ForkSource | null> {
  const latestVersionId = await getLatestVersionId(packageId);
  if (!latestVersionId) return null;

  const [row] = await db
    .select({ version: packageVersions.version, manifest: packageVersions.manifest })
    .from(packageVersions)
    .where(eq(packageVersions.id, latestVersionId))
    .limit(1);
  if (!row) return null;

  const zip = await downloadVersionZip(packageId, row.version);
  if (!zip) throw versionArtifactUnavailable(packageId, row.version);
  return {
    label: `Source version ${row.version}`,
    version: row.version,
    manifest: asRecord(row.manifest),
    files: unzipPackageArchive(zip),
  };
}

async function copySource(
  orgId: string,
  orgSlug: string,
  sourcePackageId: string,
  source: ForkSource,
  targetName: string,
  cfg: PackageTypeConfig,
  homeSpaceId: string,
  userId?: string,
): Promise<ForkResult | ForkError> {
  // Build target packageId
  const targetId = `@${orgSlug}/${targetName}`;

  // Check for collision
  const existing = await getPackageById(targetId);
  if (existing) return { code: "NAME_COLLISION", existingId: targetId };

  const renamed = dropRetiredDependencyKeys({ ...source.manifest, name: targetId });
  const updatedManifest = withoutAppstrateTools(renamed)?.value ?? renamed;

  // Look, warn, NEVER reject. A source manifest invalid for any reason (missing `type` /
  // `schema_version`, a null/array jsonb column) would otherwise mint a fresh
  // draft row, version row and ZIP unnoticed. Rejecting is not an option:
  // manifests today's validator refuses DO sit in the catalog, and a gate here
  // would make them permanently un-forkable — the fork is a READ of an
  // immutable, unrepairable artifact. Every create path validates author input
  // unconditionally and 400s, so no NEW invalid manifest enters the catalog;
  // this fork is the one path that propagates a stored one (a
  // `type: "provider"` manifest, for instance), the price of staying forkable.
  // So the operator gets a log line, and the fork proceeds.
  const validation = validateManifest(updatedManifest, { retiredDependencyKeys: "tolerate" });
  if (!validation.valid) {
    logger.warn("forking an invalid manifest", {
      sourcePackageId,
      packageId: targetId,
      version: source.version,
      errors: validation.errors,
    });
  }

  // Same reason the check above only warns, applied to the identity itself: a
  // drifted `type` (a `provider` row, or a snapshot whose
  // type no longer matches its `packages.type` row) sits in an immutable,
  // unrepairable artifact, so the fork is the one path allowed to normalize it.
  // `createOrgItem` used to do this silently for every caller, which is how a
  // manifest valid for one type became a stored manifest no schema accepts;
  // it now REFUSES divergence, so the repair lives here.
  if (updatedManifest.type !== cfg.type) {
    logger.warn("normalizing drifted manifest type on fork", {
      sourcePackageId,
      packageId: targetId,
      version: source.version,
      manifestType: String(updatedManifest.type),
      packageType: cfg.type,
    });
    updatedManifest.type = cfg.type;
  }

  // Unlike the schema check above, the type's write-path manifest policy DOES
  // reject: the fork mints a draft that every connect reads, and a camelCase
  // identity claim key there would key its new connections on the fallback in
  // silence. The source's owner fixes it by publishing a conforming version.
  assertManifestConforms(cfg.type, updatedManifest, `${source.label}: `);

  // `packages.draft_content` of the fork, read from the SAME declaration every
  // other writer of that column reads (`PACKAGE_CONTENT_ENTRY`) rather than
  // from a hardcoded `prompt.md`/`SKILL.md` pair. That pair covered two of the
  // three types: an integration forked to `""` even when its bundle shipped a
  // real `INTEGRATION.md`, a column NO import of the same bytes would ever
  // produce, which then read back as a 0-byte `INTEGRATION.md` in the file
  // explorer, while `?version=…` still served the file.
  //
  // The absence branch reproduces `parsePackageZip`'s own manifest-text
  // fallback, so the fork's column is byte-identical to what importing the
  // fork's bytes would have stored — INCLUDING the rewrite: the manifest text
  // is the fork's OWN manifest (renamed, normalized), the exact bytes written
  // to `manifest.json` in both draft storage and the published ZIP below.
  //
  // A REQUIRED entry missing from the archive gets no fallback, because the
  // parser has none either (`checkCompanionFiles` rejects such a bundle at
  // import). Storing the manifest there would make `applyDraftOverlay`
  // materialize manifest JSON AS the agent's `prompt.md`.
  const manifestText = JSON.stringify(updatedManifest, null, 2);
  const contentEntry = PACKAGE_CONTENT_ENTRY[cfg.type];
  const contentBytes = source.files[contentEntry.path];
  const content = contentBytes
    ? new TextDecoder().decode(contentBytes)
    : contentEntry.required
      ? ""
      : manifestText;

  // Build draft storage files from the source's
  const draftFiles: Record<string, Uint8Array> = {};
  for (const [path, data] of Object.entries(source.files)) {
    if (path === "manifest.json") continue;
    draftFiles[path] = data;
  }
  // The SAME `manifestText` the content fallback above may have been stored
  // from, so "the column equals this package's manifest.json" is structural
  // rather than two serializations that happen to agree today.
  draftFiles["manifest.json"] = new TextEncoder().encode(manifestText);
  refreshPackageRecord(draftFiles, source.files);

  // Create the fork package (draft): row and archive commit together, under
  // the draft lock every writer of the archive's key holds. The key may still
  // be queued for deletion by a package deleted under this id.
  const newPkg = await withPackageDraftLock(targetId, async (tx) => {
    const row = await createOrgItem(
      orgId,
      {
        id: targetId,
        name:
          typeof source.manifest.display_name === "string"
            ? source.manifest.display_name
            : undefined,
        description:
          typeof source.manifest.description === "string" ? source.manifest.description : undefined,
        content,
        createdBy: userId,
        homeSpaceId,
      },
      cfg,
      updatedManifest,
      sourcePackageId,
      tx,
    );
    await uploadPackageFiles(cfg.storageFolder, orgId, row.id, draftFiles);
    return row;
  });

  const newZipBuffer = Buffer.from(zipArtifact(draftFiles, 6));

  // Create a local published version
  await createVersionAndUpload({
    packageId: newPkg.id,
    version: source.version,
    createdBy: userId ?? null,
    zipBuffer: newZipBuffer,
    manifest: updatedManifest,
  });

  return {
    packageId: newPkg.id,
    type: cfg.type,
    forked_from: sourcePackageId,
  };
}
