// SPDX-License-Identifier: Apache-2.0

/** The system packages in memory: loaded once at boot from the shipped archives, read by id. */

import { join } from "node:path";
import { logger } from "../lib/logger.ts";
import { loadSystemPackages, type SystemPackageEntry } from "@appstrate/core/system-packages";
import { compareVersionsDesc } from "@appstrate/core/semver";
import { isPartOfRun } from "@appstrate/core/integration";

export type { SystemPackageEntry };

/** System packages dir: AFPS packages live alongside the API source. */
const SYSTEM_PACKAGES_DIR = join(import.meta.dir, "../../../../system-packages");

// Canonical entry per packageId (highest semver). Drives `packages.draftManifest`,
// `isSystemPackage()` lookups, and the public package-list UI.
let systemPackages: ReadonlyMap<string, SystemPackageEntry> = new Map();
// Every loaded version, all packages combined. The boot sync iterates this list
// to register each version in `package_versions` so semver ranges like `^1.0.0`
// resolve correctly even when a newer major has shipped.
let systemPackageVersions: readonly SystemPackageEntry[] = [];
// Ids of the integrations among `systemPackages` that are part of the run (`isPartOfRun`),
// computed when a registry is installed ({@link installRegistry}).
let runtimeBoundIntegrationIds: readonly string[] = [];

/** Install `entries` as the canonical registry, with the lists derived from it. */
function installRegistry(entries: ReadonlyMap<string, SystemPackageEntry>): void {
  systemPackages = entries;
  runtimeBoundIntegrationIds = [...entries.values()]
    .filter((e) => e.type === "integration" && isPartOfRun(e.manifest))
    .map((e) => e.packageId);
}

/** Load system packages from AFPS archives. Call once at boot. */
export async function initSystemPackages(): Promise<void> {
  const result = await loadSystemPackages(SYSTEM_PACKAGES_DIR);

  for (const w of result.warnings) {
    logger.warn("System package invalid — skipping", { file: w.file, error: w.error });
  }

  // Pick the highest semver per packageId as canonical. Filesystem readdir
  // order is platform-dependent, so a Map.set race over multi-version
  // packages would otherwise yield a non-deterministic canonical version.
  const pkgMap = new Map<string, SystemPackageEntry>();
  for (const entry of result.packages) {
    const current = pkgMap.get(entry.packageId);
    if (!current || compareVersionsDesc(entry.version, current.version) < 0) {
      pkgMap.set(entry.packageId, entry);
    }
    logger.debug("System package loaded", {
      id: entry.packageId,
      type: entry.type,
      version: entry.version,
    });
  }
  installRegistry(pkgMap);
  systemPackageVersions = result.packages;

  logger.info("System packages loaded", {
    total: pkgMap.size,
    versions: result.packages.length,
    packageIds: [...pkgMap.keys()],
  });
}

// ─── Generic system package accessors ───

export function getSystemPackages(): ReadonlyMap<string, SystemPackageEntry> {
  return systemPackages;
}

/** Every loaded entry across all versions, which the boot sync registers in `package_versions`. */
export function getAllSystemPackageVersions(): readonly SystemPackageEntry[] {
  return systemPackageVersions;
}

export function isSystemPackage(id: string): boolean {
  return systemPackages.has(id);
}

/**
 * Ids of the system integrations that are part of the run itself (`isPartOfRun`: bound to the
 * runtime, or giving the run its workspace). The activation rule switches them on in every space
 * that holds no row for them, and their tool definitions count as approved by the release.
 */
export function listRuntimeBoundSystemIntegrationIds(): readonly string[] {
  return runtimeBoundIntegrationIds;
}

/**
 * Test-only: install a registry and return the undo. `getTestApp()` skips
 * `boot()`, so the registry is empty under test and every boot-registry branch
 * (e.g. the integration-bundle byte route's system short-circuit, one of the
 * paths that serve without `?version=` beside a draft-frozen run and an unpublished connect
 * grant) is otherwise unreachable. Restoring matters:
 * `bun test` runs the whole suite in one process, and a registry left populated
 * would flip `isSystemPackage()` for every file that runs after.
 */
export function _setSystemPackagesForTesting(
  entries: ReadonlyMap<string, SystemPackageEntry>,
): () => void {
  const previous = systemPackages;
  installRegistry(entries);
  return () => {
    installRegistry(previous);
  };
}
