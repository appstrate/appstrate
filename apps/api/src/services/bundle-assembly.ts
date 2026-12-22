// SPDX-License-Identifier: Apache-2.0

/**
 * Platform-side bundle assembly, over the runtime primitives.
 *
 * The run ({@link buildAgentPackage}) and the export share one assembly,
 * {@link assembleAgentBundle}; only the import plumbs a catalog of its own.
 *
 * Runtime primitives are in `@appstrate/afps-runtime/bundle`:
 *   - `buildBundleFromCatalog` — transitive walk
 *   - `buildBundleFromAfps` — raw .afps → Bundle (import path)
 *   - `writeBundleToBuffer` — deterministic `.afps-bundle` serialization
 */

import {
  buildBundleFromAfps,
  buildBundleFromCatalog,
  extractRootFromAfps,
  formatPackageIdentity,
  writeBundleToBuffer,
  type Bundle,
  type BundleMetadata,
  type BundlePackage,
} from "@appstrate/afps-runtime/bundle";
import { DbPackageCatalog } from "./run-launcher/db-package-catalog.ts";
import { RunPackageCatalog } from "./run-launcher/run-package-catalog.ts";
import { downloadVersionZip } from "./package-storage.ts";
import {
  assertIntegrationVersionsResolved,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
  type ResolvedIntegrationVersionMap,
} from "./integration-service.ts";
import { getVersionRow, versionArtifactUnavailable } from "./package-versions.ts";
import { ApiError, notFound } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import type { LoadedPackage } from "../types/index.ts";

export interface BundleAssemblyScope {
  orgId: string;
  spaceId: string;
}

/**
 * The one assembly of an agent bundle, shared by the run hot path
 * ({@link buildAgentPackage}) and the export ({@link buildExportBundle}), so both
 * hand over the same members for the same frozen versions.
 *
 * Members are the skills (pins resolved against published versions, per-run
 * `dependencyOverrides` applied) and the integrations at the version the
 * caller FROZE in `integrationVersions` — the bundle never resolves an
 * integration version itself. An integration absent from that map (soft miss:
 * not found, wrong type, invalid) is skipped with a warning, the same set the
 * spawn resolver drops.
 */
export async function assembleAgentBundle(
  root: BundlePackage,
  opts: {
    orgId: string;
    integrationVersions: ResolvedIntegrationVersionMap;
    /** The manifests the run's spawn reads — see `RunPackageCatalog`. A run passes it, an export has no spawn. */
    spawnManifests?: IntegrationManifestCache;
    dependencyOverrides?: Record<string, string> | null;
    /** The bundle will run: apply the AFPS signature policy to every fetch. */
    forExecution: boolean;
    metadata?: BundleMetadata;
    onWarn?: (message: string) => void;
  },
): Promise<Bundle> {
  return buildBundleFromCatalog(
    root,
    new RunPackageCatalog({
      orgId: opts.orgId,
      dependencyOverrides: opts.dependencyOverrides ?? null,
      integrationVersions: opts.integrationVersions,
      ...(opts.spawnManifests ? { spawnManifests: opts.spawnManifests } : {}),
      forExecution: opts.forExecution,
    }),
    {
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
      depTypes: ["skills", "integrations"],
      optionalDepTypes: ["integrations"],
      ...(opts.onWarn ? { onWarn: opts.onWarn } : {}),
    },
  );
}

interface AgentPackageResult {
  zip: Buffer;
  /**
   * Parsed in-memory bundle — shared with `prompt-builder.ts` so the
   * platform system prompt derives skills, integrations, and schemas
   * from the SAME source the run loop will load.
   */
  bundle: Bundle;
}

/**
 * Build a multi-package `.afps-bundle` for the run hot path.
 *
 * The returned ZIP is the canonical bundle format (bundle.json root +
 * per-package dirs under `packages/@scope/name/version/`). The
 * loader (`readBundleFromBuffer`, `@appstrate/afps-runtime/bundle`) parses
 * it directly into a {@link Bundle} the PiRunner + resolvers consume.
 * Members are the agent, its skills (`SKILL.md`) and its integrations
 * (`INTEGRATION.md`); see {@link assembleAgentBundle}.
 *
 * Skills resolve against PUBLISHED versions honoring each pin
 * (exact → dist-tag → semver range) — what makes a run reproducible.
 * A dependency's mutable draft never leaks into a consumer's run unless
 * the caller explicitly opts that dependency in via `dependencyOverrides`
 * (the skill-development edit loop). An unsatisfiable pin (including a
 * never-published dependency) throws `DEPENDENCY_UNRESOLVED` rather than
 * silently falling back to the draft. Integrations come from the run's
 * frozen `integrationVersions` (`freezeRunSpawnDependencies`).
 */
export async function buildAgentPackage(
  agent: LoadedPackage,
  orgId: string,
  deps: {
    /** The run's frozen integration versions (`runs.resolved_integration_versions`). */
    integrationVersions: ResolvedIntegrationVersionMap;
    /** The run's kickoff manifest cache, which its spawn reads. */
    manifestCache?: IntegrationManifestCache;
    /**
     * Per-run dependency overrides (`{ "@scope/name": "draft" | <spec> }`).
     * Run-scoped only — never read from the manifest. See {@link RunPackageCatalog}.
     */
    dependencyOverrides?: Record<string, string> | null;
  },
): Promise<AgentPackageResult> {
  const manifest = agent.manifest as Record<string, unknown>;
  const name = typeof manifest.name === "string" ? manifest.name : null;
  const version = typeof manifest.version === "string" ? manifest.version : null;
  if (!name || !version || !name.startsWith("@") || !name.includes("/")) {
    throw new Error(
      `buildAgentPackage: agent ${agent.id} has no valid scoped name/version in its manifest`,
    );
  }

  const rootFiles = new Map<string, Uint8Array>([
    ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest, null, 2))],
    ["prompt.md", new TextEncoder().encode(agent.prompt)],
  ]);
  const root: BundlePackage = {
    identity: formatPackageIdentity(name as `@${string}/${string}`, version),
    manifest,
    files: rootFiles,
    integrity: "",
  };

  // Timing instrumentation: dependency members are fetched here one storage
  // round-trip at a time (RunPackageCatalog → downloadVersionZip per member).
  // For an inline run this is the per-run critical-path cost a persisted
  // agent avoids (it pulls one pre-built versioned ZIP), and the prime
  // suspect for the inline-vs-persisted latency gap. Logging the duration +
  // member count makes that measurable in prod instead of guessed.
  const buildStart = performance.now();
  const bundle = await assembleAgentBundle(root, {
    orgId,
    integrationVersions: deps.integrationVersions,
    ...(deps.manifestCache ? { spawnManifests: deps.manifestCache } : {}),
    dependencyOverrides: deps.dependencyOverrides ?? null,
    forExecution: true,
    onWarn: (message) => {
      logger.warn("buildAgentPackage: bundle builder warning", { agentId: agent.id, message });
    },
  });
  logger.info("buildAgentPackage: bundle assembled", {
    agentId: agent.id,
    memberCount: bundle.packages.size - 1,
    durationMs: Math.round(performance.now() - buildStart),
  });

  const zipBuffer = writeBundleToBuffer(bundle);

  return { zip: Buffer.from(zipBuffer), bundle };
}

/**
 * Assemble the export bundle for `root` — the same members a run of that
 * manifest gets ({@link assembleAgentBundle}), with integration versions
 * frozen exactly as a run freezes them (no overrides), and no signature
 * policy: an export hands bytes over, it does not execute them.
 *
 * An unsatisfiable integration pin fails like a run does, as
 * `DEPENDENCY_UNRESOLVED` carrying `details.missing` (422 dependency_unresolved).
 */
async function buildExportBundle(
  root: BundlePackage,
  scope: BundleAssemblyScope,
  metadata?: BundleMetadata,
): Promise<Bundle> {
  const integrationVersions = assertIntegrationVersionsResolved(
    await resolveRunIntegrationVersions({
      agentManifest: root.manifest as Record<string, unknown>,
      orgId: scope.orgId,
    }),
  );
  return assembleAgentBundle(root, {
    orgId: scope.orgId,
    integrationVersions,
    forExecution: false,
    ...(metadata ? { metadata } : {}),
  });
}

/**
 * Build a Bundle from a raw .afps archive (import path). Applies the
 * same conversion semantics as every other ingestion boundary — one
 * bug-fix surface for manifest parsing, archive sanitization, and
 * integrity computation.
 */
export async function buildBundleFromUploadedAfps(
  archive: Uint8Array,
  scope: BundleAssemblyScope,
  metadata?: BundleMetadata,
): Promise<Bundle> {
  const catalog = new DbPackageCatalog({ orgId: scope.orgId });
  return buildBundleFromAfps(archive, catalog, { metadata });
}

// ---------------------------------------------------------------------------
// Export path — build a Bundle for GET /api/agents/:scope/:name/bundle
// ---------------------------------------------------------------------------

/**
 * Resolve the version of a package that should be exported.
 *
 * Resolution order — TWO steps, the same two a run has:
 *   1. Explicit `versionSpec` (exact / dist-tag / semver range) — 404 if
 *      unresolvable.
 *   2. The `"latest"` dist-tag of the package.
 *
 * There is no per-space step between them. A placement carries no version,
 * so "the version this space runs" and "the latest published version" are the
 * same sentence; an export that answered anything else would hand the CLI
 * different bytes from the ones a server-side run of the same agent executes.
 *
 * Returns the resolved version and its catalog manifest. Throws `notFound` if
 * no version exists for the package.
 */
export async function resolveExportVersion(packageId: string, versionSpec?: string | null) {
  const row = await getVersionRow(packageId, versionSpec || "latest");
  if (row) return row;
  throw notFound(
    versionSpec
      ? `Version '${versionSpec}' not found for '${packageId}'`
      : `No exportable version found for '${packageId}' — publish a version first, then retry`,
  );
}

/**
 * Build an export Bundle for the given package at the resolved version.
 *
 * The root's MANIFEST is the version's catalog row (`package_versions.manifest`),
 * the one a server-side run of that version executes (`resolveAgentRunVersion`);
 * its other files come from the version's AFPS ZIP, extracted by the same
 * primitive as ingestion (`extractRootFromAfps`), so the export hands the CLI the
 * manifest a run of that version executes. Members are assembled via
 * {@link buildExportBundle}; the result serialises via
 * {@link writeBundleToBuffer}, which recomputes every RECORD and integrity.
 */
export async function buildBundleForAgentExport(
  packageId: string,
  scope: BundleAssemblyScope,
  opts: { versionSpec?: string | null; metadata?: BundleMetadata } = {},
): Promise<Bundle> {
  const { version, manifest } = await resolveExportVersion(packageId, opts.versionSpec);
  const zip = await downloadVersionZip(packageId, version);
  if (!zip) throw versionArtifactUnavailable(packageId, version);
  const root = withCatalogManifest(extractRootFromAfps(new Uint8Array(zip)), manifest);
  return buildExportBundle(root, scope, opts.metadata);
}

/**
 * `root` with `manifest` as its manifest. Returned as-is when the archive's
 * manifest already says the same thing, so its bytes (and a `signature.sig`
 * over them) are kept. Otherwise `manifest.json` is rewritten and
 * `signature.sig` is dropped: the signature covers the archive's bytes, which
 * the root no longer carries.
 */
function withCatalogManifest(
  root: BundlePackage,
  manifest: Record<string, unknown>,
): BundlePackage {
  if (Bun.deepEquals(root.manifest, manifest)) return root;
  const files = new Map(root.files);
  files.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  files.delete("signature.sig");
  return { ...root, manifest: manifest as BundlePackage["manifest"], files, integrity: "" };
}

/**
 * Build a Bundle whose ROOT is the agent's DRAFT state (the
 * `packages.draftManifest` + `packages.draftContent` columns) and whose
 * dependencies are the PUBLISHED versions its manifest pins select (skills and
 * integrations alike — see {@link buildExportBundle}).
 *
 * The draft is the root and only the root. `?source=draft` is the export of a
 * `version=draft` run, so it must hand the CLI the bytes that run executes —
 * and a server-side `version=draft` run without `dependency_overrides` resolves
 * `dependencies.skills` against published versions
 * (`RunPackageCatalog`). Walking the closure against draft
 * state instead would ship the working copy of a skill the caller may not even
 * write, which the run route refuses with `403 draft_not_writable` — one
 * selector cannot mean two sets of bytes depending on which door asked. A
 * dependency whose pin resolves to nothing fails here exactly as it fails a
 * run: `422 dependency_unresolved`, naming the skill, never a silent draft
 * fallback. Running a skill's working copy stays possible, by the one act that
 * says so: `dependency_overrides`, which carries its own write-authority gate.
 *
 * Failure mode: if the manifest's `name` / `version` are missing or
 * malformed (e.g. a half-written draft), throws a 400 — drafts must
 * still satisfy the AFPS identity contract before we'll bundle them.
 */
export async function buildBundleFromAgentDraft(
  agent: LoadedPackage,
  scope: BundleAssemblyScope,
  metadata?: BundleMetadata,
): Promise<Bundle> {
  const manifest = agent.manifest as Record<string, unknown>;
  const name = typeof manifest.name === "string" ? manifest.name : null;
  const version = typeof manifest.version === "string" ? manifest.version : null;
  if (!name || !version || !name.startsWith("@") || !name.includes("/")) {
    throw new ApiError({
      status: 400,
      code: "invalid_draft_manifest",
      title: "Invalid Draft Manifest",
      detail: `Draft for '${agent.id}' is missing a valid scoped name + version — fix the manifest before running`,
    });
  }
  const rootFiles = new Map<string, Uint8Array>([
    ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest, null, 2))],
    ["prompt.md", new TextEncoder().encode(agent.prompt)],
  ]);
  const root: BundlePackage = {
    identity: formatPackageIdentity(name as `@${string}/${string}`, version),
    manifest,
    files: rootFiles,
    integrity: "",
  };
  return buildExportBundle(root, scope, metadata);
}
