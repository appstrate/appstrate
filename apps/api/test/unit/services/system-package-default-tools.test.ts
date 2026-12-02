// SPDX-License-Identifier: Apache-2.0

/**
 * Default-tool conformance for the shipped system packages.
 *
 * `default_tools` is what an agent inherits when it declares an integration
 * with no `integrations_configuration.<id>.tools`. An integration with a
 * callable surface and no usable default hands that agent zero tools: the run
 * aborts at boot, with nothing pointing back at the integration manifest.
 *
 * Three invariants, judged offline with the platform's own resolvers: the
 * default is named and non-empty, each default is a tool the integration
 * exposes, and every scope a manifest requires (an auth's `required_scopes`,
 * a tool's `tools_policy.*.required_scopes`) is one its auth's `scope_catalog`
 * declares. A default may name fewer tools than the integration exposes.
 */

import { describe, it, expect, beforeAll } from "bun:test";
import { join } from "node:path";
import {
  loadSystemPackages,
  type LoadSystemPackagesResult,
  type SystemPackageEntry,
} from "@appstrate/core/system-packages";
import { isToolsWildcard } from "@appstrate/core/dependencies";
import {
  getLocalServer,
  resolveEffectiveToolSelection,
  resolveIntegrationToolCatalog,
  type IntegrationManifest,
} from "@appstrate/core/integration";

const ARCHIVE_DIR = join(import.meta.dir, "../../../../../system-packages");

interface Pkg {
  packageId: string;
  sourceKind: string | undefined;
  manifest: IntegrationManifest;
  /** Resolved tool names: `hidden_tools` subtracted, `api_call` / `api_upload` appended. */
  catalog: Set<string>;
  missingServer?: string;
}

/** Integrations an agent can call: a `remote` or `local` source, or a non-empty catalog. */
function callableIntegrations(packages: SystemPackageEntry[]): Pkg[] {
  const callable: Pkg[] = [];
  for (const entry of packages) {
    if (entry.type !== "integration") continue;
    const manifest = entry.manifest as unknown as IntegrationManifest;
    const sourceKind = (entry.manifest.source as { kind?: string } | undefined)?.kind;
    const catalog = resolveIntegrationToolCatalog({ integration: manifest }).map(
      (tool) => tool.name,
    );
    if (sourceKind !== "remote" && sourceKind !== "local" && catalog.length === 0) continue;
    callable.push({
      packageId: entry.packageId,
      sourceKind,
      manifest,
      catalog: new Set(catalog),
      ...(sourceKind === "local" && !getLocalServer(manifest)
        ? { missingServer: "(no runnable source.server)" }
        : {}),
    });
  }
  return callable.sort((a, b) => a.packageId.localeCompare(b.packageId));
}

function namedDefaults(manifest: IntegrationManifest): readonly string[] {
  const selection = resolveEffectiveToolSelection(undefined, manifest);
  return selection === undefined || isToolsWildcard(selection) ? [] : selection;
}

describe("system-package default_tools", () => {
  let archive: LoadSystemPackagesResult;
  let callable: Pkg[];

  beforeAll(async () => {
    archive = await loadSystemPackages(ARCHIVE_DIR);
    callable = callableIntegrations(archive.packages);
  });

  // An unreadable directory loads as an empty set, and a filter that drops a
  // source kind only shortens the loops below: both would pass over nothing.
  it("reads the archives and judges every source kind", () => {
    expect(archive.warnings).toEqual([]);
    expect(archive.packages.length).toBeGreaterThan(0);
    expect(callable.length).toBeGreaterThan(0);
    expect([...new Set(callable.map((p) => p.sourceKind))]).toEqual(
      expect.arrayContaining(["remote", "local", "none"]),
    );
  });

  // Without it the catalog falls back to `tools_policy` keys, not the server's tools.
  it("gives every local integration a runnable inline server", () => {
    const missing = callable
      .filter((p) => p.missingServer !== undefined)
      .map((p) => `${p.packageId}: ${p.missingServer}`);
    expect(missing).toEqual([]);
  });

  // A wildcard is refused: it inherits every tool the upstream adds later.
  it("gives every callable integration a named, non-empty default", () => {
    const offenders: string[] = [];
    for (const pkg of callable) {
      const selection = resolveEffectiveToolSelection(undefined, pkg.manifest);
      if (selection === undefined) {
        offenders.push(`${pkg.packageId} (${pkg.sourceKind}): no default_tools`);
      } else if (isToolsWildcard(selection)) {
        offenders.push(`${pkg.packageId} (${pkg.sourceKind}): default_tools is the "*" wildcard`);
      } else if (selection.length === 0) {
        offenders.push(`${pkg.packageId} (${pkg.sourceKind}): default_tools is empty`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // A default renamed upstream, or hidden by the same manifest, registers nothing at boot.
  it("names only tools the integration exposes", () => {
    const offenders: string[] = [];
    for (const pkg of callable) {
      const unknown = namedDefaults(pkg.manifest).filter((tool) => !pkg.catalog.has(tool));
      if (unknown.length > 0) {
        offenders.push(`${pkg.packageId}: not in the tool catalog: ${unknown.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // A scope outside the catalog is refused by the connect kickoff (`scope_not_in_catalog`), so a
  // default connection, or an agent selecting the tool, could never be connected.
  it("requires only scopes the auth's scope_catalog declares", () => {
    const offenders: string[] = [];
    let judged = 0;
    for (const pkg of callable) {
      for (const [authKey, auth] of Object.entries(pkg.manifest.auths ?? {})) {
        if (auth.type !== "oauth2" || !auth.scope_catalog?.length) continue;
        const catalog = new Set(auth.scope_catalog.map((entry) => entry.value));
        const required: [string, readonly string[]][] = [
          [`auths.${authKey}.required_scopes`, auth.required_scopes ?? []],
          ...Object.entries(pkg.manifest.tools_policy ?? {}).map(
            ([tool, policy]): [string, readonly string[]] => [
              `tools_policy.${tool}.required_scopes.${authKey}`,
              policy.required_scopes?.[authKey] ?? [],
            ],
          ),
        ];
        for (const [where, scopes] of required) {
          for (const scope of scopes) {
            judged++;
            if (!catalog.has(scope)) {
              offenders.push(`${pkg.packageId}: ${where} names ${scope}, not in the catalog`);
            }
          }
        }
      }
    }
    expect(judged).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
