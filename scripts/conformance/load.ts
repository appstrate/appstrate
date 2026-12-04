// SPDX-License-Identifier: Apache-2.0

/**
 * Load the built system-package archives and classify each by behavioural
 * class (see `PackageClass`). Reads the shipped `.afps` artifacts — the same
 * bytes loaded at boot — via `loadSystemPackages`, so the harness tests what
 * actually ships, not the loose source tree.
 */

import { isRuntimeBoundIntegration } from "@appstrate/core/integration";
import { loadSystemPackages, type SystemPackageEntry } from "@appstrate/core/system-packages";
import type { Finding, PackageClass } from "./types.ts";

interface ClassifiedPackage {
  entry: SystemPackageEntry;
  klass: PackageClass;
}

/** Read `source.kind` from a raw manifest, tolerating missing/foreign shapes. */
function sourceKind(manifest: Record<string, unknown>): string | undefined {
  const source = manifest.source;
  if (source && typeof source === "object") {
    const kind = (source as { kind?: unknown }).kind;
    if (typeof kind === "string") return kind;
  }
  return undefined;
}

/** Map a loaded package to its behavioural class. */
export function classify(entry: SystemPackageEntry): PackageClass {
  if (entry.type === "integration") {
    // Before `source.kind`: a runtime-bound integration declares a placeholder
    // `source.remote.url` that must never be probed as a third-party MCP.
    if (isRuntimeBoundIntegration(entry.manifest)) return "integration-runtime";
    const kind = sourceKind(entry.manifest);
    if (kind === "local") return "integration-local";
    return kind === "remote" ? "mcp-remote" : "integration-cred";
  }
  return "other";
}

/** The one line a runtime-bound package gets, so its skipped live probe is visible in the report. */
export function runtimeBoundFinding(entry: SystemPackageEntry): Finding {
  return {
    packageId: entry.packageId,
    check: "mcp-runtime-bound",
    severity: "info",
    message:
      "served by the runtime — no live probe; manifest ↔ runtime parity is tested by apps/api/test/integration/routes/run-tools-mcp.test.ts",
  };
}

/**
 * Load + classify every archive in `dir`. Unreadable archives surface as
 * `warnings` (propagated by the caller as failures).
 */
export async function loadClassified(dir: string): Promise<{
  packages: ClassifiedPackage[];
  warnings: Array<{ file: string; error: string }>;
}> {
  const { packages, warnings } = await loadSystemPackages(dir);
  return {
    packages: packages.map((entry) => ({ entry, klass: classify(entry) })),
    warnings,
  };
}
