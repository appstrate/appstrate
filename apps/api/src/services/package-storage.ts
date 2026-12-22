// SPDX-License-Identifier: Apache-2.0

import { zipArtifact, type Zippable } from "@appstrate/core/zip";
import { verifyArtifactIntegrity } from "@appstrate/core/integrity";
import * as storage from "@appstrate/db/storage";
import { logger } from "../lib/logger.ts";
import { BundleError } from "@appstrate/afps-runtime/bundle";
import { getErrorMessage } from "@appstrate/core/errors";
import { loadAndVerifyBundle } from "./run-launcher/bundle-signature-policy.ts";
import { AGENT_PACKAGES_BUCKET, versionZipKey } from "./package-storage-keys.ts";
import { deleteUnlessReclaimed } from "./package-storage-deletion.ts";

// Bucket + key layout live in a LEAF module, shared with the deletion outbox and
// the orphan scanner. Re-exported here for existing call sites.
const BUCKET = AGENT_PACKAGES_BUCKET;
export { AGENT_PACKAGES_BUCKET, versionZipKey };

const ZIP_COMPRESSION_LEVEL = 6;

/**
 * Download a versioned package ZIP from Storage.
 *
 * When `expectedIntegrity` (SRI sha256 over the raw ZIP bytes, stored in
 * `package_versions.integrity` at publish) is given, a mismatch throws —
 * storage corruption or tampering at rest. The signature policy is NOT
 * applied here: see {@link downloadVersionZipForExecution}.
 *
 * Returns `null` if the object does not exist.
 */
export async function downloadVersionZip(
  packageId: string,
  version: string,
  expectedIntegrity?: string | null,
): Promise<Buffer | null> {
  const path = versionZipKey(packageId, version);
  const data = await storage.downloadFile(BUCKET, path);
  if (!data) return null;

  const bytes = new Uint8Array(data);

  if (expectedIntegrity) {
    const result = verifyArtifactIntegrity(bytes, expectedIntegrity);
    if (!result.valid) {
      logger.error("Integrity mismatch on version download", {
        packageId,
        version,
        expected: expectedIntegrity,
        computed: result.computed,
      });
      // Must be a typed `BundleError`: the run pipeline maps those onto the
      // RFC 9457 contract; a bare Error would reach the global handler as an
      // opaque `500 internal_error` with no detail.
      throw new BundleError(
        "INTEGRITY_MISMATCH",
        `Integrity check failed for ${packageId}@${version}`,
        { packageId, version },
      );
    }
  }

  return Buffer.from(data);
}

/**
 * {@link downloadVersionZip} plus the AFPS signature policy, for bytes about
 * to be EXECUTED. Display/copy/export reads use the plain download.
 */
export async function downloadVersionZipForExecution(
  packageId: string,
  version: string,
  expectedIntegrity?: string | null,
): Promise<Buffer | null> {
  const zip = await downloadVersionZip(packageId, version, expectedIntegrity);
  if (zip) await loadAndVerifyBundle(new Uint8Array(zip), packageId);
  return zip;
}

/**
 * Delete a versioned package ZIP from Storage unless a version row claims it.
 * Swallows errors (best-effort).
 *
 * The row-delete path does not use this — `deletePackageVersion` enqueues the
 * purge on the transactional outbox inside its own transaction. What remains is
 * ROLLBACK cleanup in `createVersionAndUpload`: the version row was rolled back,
 * so there is no committed transaction to hang an outbox row off, and inventing
 * a standalone insert would not buy the atomicity the outbox exists for. If
 * this best-effort delete fails, the bytes sit unreferenced until the
 * reconciliation scanner (`scripts/storage-orphans.ts`, which now covers
 * `agent-packages`) finds them. A concurrent publish of the same version that
 * committed in the meantime owns the key, so the delete keeps it.
 */
export async function deleteVersionZip(packageId: string, version: string): Promise<void> {
  const path = versionZipKey(packageId, version);
  try {
    await deleteUnlessReclaimed(BUCKET, path, () => storage.deleteFile(BUCKET, path));
  } catch (error) {
    logger.warn("Failed to delete version ZIP (best-effort)", {
      packageId,
      version,
      error: getErrorMessage(error),
    });
  }
}

/** Upload a package ZIP to Storage. */
export async function uploadPackageZip(
  packageId: string,
  version: string,
  zipBuffer: Uint8Array,
): Promise<void> {
  const path = versionZipKey(packageId, version);
  try {
    await storage.uploadFile(BUCKET, path, zipBuffer);
  } catch (error) {
    logger.error("Failed to upload agent package", {
      packageId,
      version,
      error: getErrorMessage(error),
    });
    throw error;
  }
}

/** Build a minimal ZIP with just manifest.json + a content file (default: prompt.md). */
export function buildMinimalZip(
  manifest: Record<string, unknown>,
  content: string,
  contentFileName = "prompt.md",
): Buffer {
  const entries: Zippable = {
    "manifest.json": new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    [contentFileName]: new TextEncoder().encode(content),
  };
  return Buffer.from(zipArtifact(entries, ZIP_COMPRESSION_LEVEL));
}
