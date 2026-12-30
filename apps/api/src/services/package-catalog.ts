// SPDX-License-Identifier: Apache-2.0

import { eq, and, count, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, spaces } from "@appstrate/db/schema";
import type { PackageType } from "@appstrate/core/validation";
import { parseManifestSkills } from "@appstrate/core/dependencies";
import { caretRange } from "@appstrate/core/semver";
import type { AgentManifest, LoadedPackage } from "../types/index.ts";
import { asRecord } from "@appstrate/core/safe-json";
import { orgOrSystemFilter, notEphemeralFilter } from "../lib/package-helpers.ts";
import { extractSkillIdsFromManifest, parseDraftManifest } from "../lib/manifest-utils.ts";
import { placedSql } from "./package-activation.ts";
import { isPackageReadableInSpace } from "./package-placement.ts";
import { publishedVersionSelector } from "./package-versions.ts";
import type { SpaceRef } from "./space-reach.ts";
import type { DbOrTx } from "../lib/db-helpers.ts";

interface DbPackageRow {
  id: string;
  draftManifest: unknown;
  draftContent: string;
  source?: string;
  updatedAt?: Date;
}

/**
 * One entry of a manifest's `dependencies.skills` map, paired with what the
 * org/system catalog knows about it.
 *
 * Every DECLARED skill gets an entry — `resolved: false` marks one the
 * declaring package cannot reach. Callers that filter (readiness, run
 * paths) and callers that display (detail DTOs, missing ones included) read
 * the same array; absence is a flag, never a shorter list.
 */
interface DeclaredSkill {
  id: string;
  /** Range declared by the manifest, or caret-of-current when it carries none. */
  version: string;
  /** True when a skill package with this id is PLACED where the declaring package lives. */
  resolved: boolean;
  name?: string;
  description?: string;
}

/**
 * WHERE a declared dependency is judged from — the declaring package's own
 * HOME, or the current space when it has none.
 *
 * The home is the right anchor because a closure belongs to the package that
 * declares it, not to the space a run happens to start in: an agent homed in
 * team space T and placed in space U must keep running U's launches with the
 * skills T placed beside it.
 *
 * The fallback covers the two rows that carry no home: a SYSTEM agent, whose
 * skills pass `placedSql` on `source` alone, and an inline run's
 * `ephemeral` shadow, whose references
 * `assertPackageDependenciesAccessible` has already judged against the
 * caller's own reach.
 *
 * `declaringPackageId` is the CATALOGUE row's id — never `manifest.name`,
 * which an inline run's caller writes freely and could therefore point at
 * somebody else's agent to borrow its home.
 */
async function placementAnchor(
  declaringPackageId: string,
  orgId: string,
  spaceId: string,
): Promise<string> {
  const [row] = await db
    .select({ homeSpaceId: packages.homeSpaceId })
    .from(packages)
    .where(and(eq(packages.id, declaringPackageId), orgOrSystemFilter(orgId)))
    .limit(1);
  return row?.homeSpaceId ?? spaceId;
}

/** The skills of `skillIds` a declaring package may reach, placement judged from `anchor`. */
const reachedSkills = (skillIds: readonly string[], orgId: string, anchor: SpaceRef) =>
  and(
    inArray(packages.id, [...skillIds]),
    eq(packages.type, "skill"),
    orgOrSystemFilter(orgId),
    placedSql(anchor),
  );

function dbRowToLoadedPackage(row: DbPackageRow): LoadedPackage {
  return {
    id: row.id,
    manifest: asRecord(row.draftManifest) as AgentManifest,
    prompt: row.draftContent,
    source: (row.source as "system" | "local") ?? "local",
    updatedAt: row.updatedAt,
  };
}

/**
 * Project a manifest's declared skill dependencies against the catalogue, as
 * the DECLARING package may reach it. The manifest handed in is the single
 * input for what is declared — the projection is recomputed per call and never
 * cached on a package object, so it cannot go stale when a caller swaps the
 * draft manifest for a published snapshot. Returns one entry per
 * declared skill, in manifest order.
 *
 * PLACEMENT is part of the question, not a gate applied afterwards (RBAC spec
 * §6.9): `placedSql` is conjoined here. Resolving on `org_id` alone
 * would make this the one reader answering for a package no route will show — a
 * skill homed in somebody's PERSONAL space — and the answer is not inert:
 * `RunPackageCatalog` carries no placement predicate of its own, so that skill's
 * bytes would be assembled into the run's bundle, and its `display_name` and
 * `description` handed to the detail page live off its draft manifest.
 *
 * An unreachable skill is therefore reported exactly as a missing one —
 * `resolved: false`, no `name`, no `description`. Telling the two apart would
 * be an existence oracle over every package the organization owns.
 *
 * No DB read happens when the manifest declares no skills.
 */
export async function resolveDeclaredSkills(
  manifest: AgentManifest,
  orgId: string,
  /** The catalogue row declaring them, and the space to fall back on — see {@link placementAnchor}. */
  declaredBy: { packageId: string; spaceId: string },
): Promise<DeclaredSkill[]> {
  const m = parseDraftManifest(manifest);
  const declaredRanges = asRecord(asRecord(m.dependencies).skills) as Record<string, string>;
  const skillIds = extractSkillIdsFromManifest(m);
  if (skillIds.length === 0) return [];

  const anchor = await placementAnchor(declaredBy.packageId, orgId, declaredBy.spaceId);
  const rows = await db
    .select({ id: packages.id, draftManifest: packages.draftManifest })
    .from(packages)
    .where(reachedSkills(skillIds, orgId, anchor));
  const bySkillId = new Map(rows.map((r) => [r.id, r]));

  return skillIds.map((id) => {
    const row = bySkillId.get(id);
    if (!row) return { id, version: declaredRanges[id] ?? "*", resolved: false };

    const depManifest = parseDraftManifest(row.draftManifest);
    return {
      id,
      // The manifest's declared range is the source of truth. When a resolved
      // dep carries none (data inconsistency — `extractSkillIdsFromManifest`
      // reads the same section), fall back to caret-of-current rather than
      // emitting a bare wildcard. `version` is "0.0.0" only for a malformed
      // draft, which would not load at runtime anyway.
      version: declaredRanges[id] ?? caretRange(depManifest.version ?? "0.0.0"),
      resolved: true,
      name: depManifest.display_name ?? undefined,
      description: depManifest.description ?? undefined,
    };
  });
}

/**
 * Whether every skill an agent declares can be given to its run, for several agents: each resolves
 * ({@link resolveDeclaredSkills}) and is published at the version it pins. `spaceId`: the space of
 * the launch.
 */
export async function skillsAvailable<
  Agent extends { homeSpaceId: string | null; manifest: Record<string, unknown> },
>(
  agents: readonly Agent[],
  orgId: string,
  spaceIds: readonly string[],
): Promise<(agent: Agent, spaceId: string) => boolean> {
  const declared = agents.flatMap(({ manifest }) => parseManifestSkills(manifest));
  if (declared.length === 0) return () => true;
  const skillIds = declared.map((skill) => skill.id);
  const anchors = new Set([...spaceIds, ...agents.flatMap((agent) => agent.homeSpaceId ?? [])]);
  const [placements, selectVersion] = await Promise.all([
    db
      .select({ skillId: packages.id, spaceId: spaces.id })
      .from(packages)
      .innerJoin(spaces, and(eq(spaces.orgId, orgId), inArray(spaces.id, [...anchors])))
      .where(reachedSkills(skillIds, orgId, spaces.id)),
    publishedVersionSelector("skill", skillIds, orgId),
  ]);
  const placed = new Set(placements.map((row) => `${row.skillId} ${row.spaceId}`));
  return (agent, spaceId) =>
    parseManifestSkills(agent.manifest).every(
      ({ id, version }) =>
        placed.has(`${id} ${agent.homeSpaceId ?? spaceId}`) && selectVersion(id, version).ok,
    );
}

/** The saved package `id`, the organization's or the system's; an inline run's shadow only on request. */
const packageNamed = (id: string, orgId: string, includeEphemeral = false) =>
  and(
    eq(packages.id, id),
    orgOrSystemFilter(orgId),
    includeEphemeral ? undefined : notEphemeralFilter(),
  );

/** {@link getPackage}'s manifest alone, for a caller that has no use for the prompt beside it. */
export async function getDraftManifest(
  id: string,
  orgId: string,
): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({ manifest: packages.draftManifest })
    .from(packages)
    .where(packageNamed(id, orgId))
    .limit(1);
  return row ? asRecord(row.manifest) : null;
}

/**
 * Get a single package by ID. Filters orgId (includes system packages via
 * orgId: null) AND excludes ephemeral shadow packages by default.
 *
 * Set `opts.includeEphemeral` to load an inline-run shadow row directly
 * (used only by the compaction worker and test fixtures — never by
 * user-facing paths).
 */
export async function getPackage(
  id: string,
  orgId: string,
  opts: { includeEphemeral?: boolean; executor?: DbOrTx } = {},
): Promise<LoadedPackage | null> {
  const pkgRows = await (opts.executor ?? db)
    .select({
      id: packages.id,
      draftManifest: packages.draftManifest,
      draftContent: packages.draftContent,
      source: packages.source,
      updatedAt: packages.updatedAt,
    })
    .from(packages)
    .where(packageNamed(id, orgId, opts.includeEphemeral))
    .limit(1);

  const pkgRow = pkgRows[0];
  if (!pkgRow) return null;

  // Deliberately does NOT resolve the skill closure. That projection depends on
  // the manifest, and a `LoadedPackage` whose manifest can later be swapped for
  // a published snapshot must not carry a projection of the draft's.
  // Callers that need it derive it explicitly via `resolveDeclaredSkills`.
  return dbRowToLoadedPackage({
    id: pkgRow.id,
    draftManifest: pkgRow.draftManifest,
    draftContent: pkgRow.draftContent ?? "",
    source: pkgRow.source,
    updatedAt: pkgRow.updatedAt,
  });
}

/**
 * Load a package PLACED in `spaceId` ({@link isPackageReadableInSpace}: system, homed there,
 * reached, or a row of the space), or `null`: the loader of the placement doors
 * (`requireAgent()`). A content door reads through `assertPackageContentRead` instead.
 */
export async function getPlacedPackage(
  id: string,
  orgId: string,
  spaceId: string,
): Promise<LoadedPackage | null> {
  const agent = await getPackage(id, orgId);
  if (!agent) return null;

  if (!(await isPackageReadableInSpace(spaceId, id))) return null;

  return agent;
}

/** Get all package IDs (system + user, scoped by org). Used for collision checks. */
export async function getAllPackageIds(orgId?: string, type?: string): Promise<string[]> {
  const conditions = [notEphemeralFilter()];
  if (orgId) {
    conditions.push(orgOrSystemFilter(orgId));
  }
  if (type) {
    conditions.push(eq(packages.type, type as PackageType));
  }
  const rows = await db
    .select({ id: packages.id })
    .from(packages)
    .where(and(...conditions));

  return rows.map((r) => r.id);
}

/**
 * Check if a package exists (system or user). Ignores ephemeral shadow
 * packages — callers (scheduler, imports) never legitimately target one.
 */
export async function packageExists(id: string): Promise<boolean> {
  const rows = await db
    .select({ cnt: count() })
    .from(packages)
    .where(and(eq(packages.id, id), notEphemeralFilter()));
  return (rows[0]?.cnt ?? 0) > 0;
}
