// SPDX-License-Identifier: Apache-2.0

/**
 * Inline-run shadow-package lifecycle.
 *
 * An inline run (`POST /api/runs/inline`, a remote run of an inline manifest, an inline child run)
 * creates a transient `packages` row with `ephemeral = true`, then feeds it through the existing
 * run pipeline. The shadow row is hidden from every user-facing catalog query
 * (notEphemeralFilter), never placed in a space, and eventually
 * compacted (manifest/prompt NULLed) by the retention worker.
 *
 * Shadow IDs use the reserved `@inline/r-<hex>` format so they remain
 * visually distinct in logs, external observability, and accidental
 * catalog queries. Collisions are prevented by the 128-bit UUID payload.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { INLINE_SHADOW_SCOPE } from "@appstrate/core/naming";
import type { AgentManifest, LoadedPackage } from "../types/index.ts";
import { isUniqueViolation } from "../lib/db-helpers.ts";
import { logger } from "../lib/logger.ts";

/**
 * Return true when the package id belongs to the reserved inline scope.
 * Cheap string test — no DB. Use this to decorate run events (e.g. webhook
 * `packageEphemeral`) without a `packages` lookup. Accepts null so callers
 * can pass `runs.package_id` directly without narrowing — a deleted-agent
 * run is treated as non-inline (the row was never an inline shadow if it
 * had a real package_id at INSERT time).
 */
export function isInlineShadowPackageId(packageId: string | null): boolean {
  return packageId !== null && packageId.startsWith(`@${INLINE_SHADOW_SCOPE}/`);
}

/**
 * Generate a unique shadow package ID. The `r-` prefix keeps the slug
 * component starting with a letter (defensive against any future tightening
 * of `SLUG_PATTERN`) while the UUID payload makes collisions negligible.
 */
export function generateShadowPackageId(): string {
  // UUID is always a valid slug suffix: [0-9a-f-]+, starts with hex.
  return `@${INLINE_SHADOW_SCOPE}/r-${crypto.randomUUID()}`;
}

interface InsertShadowPackageParams {
  orgId: string;
  createdBy: string | null;
  manifest: AgentManifest;
  prompt: string;
}

/**
 * Insert a shadow package row with `ephemeral = true`. Returns the row id.
 *
 * The ID is generated here (not by the caller) so the caller can focus on
 * validation + pipeline dispatch. On the vanishingly rare UUID collision
 * (~1 per 2^64 inserts at 128 bits) we surface a clean error and leave the
 * retry decision to the client — no in-process retry loop.
 */
export async function insertShadowPackage(params: InsertShadowPackageParams): Promise<string> {
  const { orgId, createdBy, manifest, prompt } = params;
  const id = generateShadowPackageId();

  try {
    await db.insert(packages).values({
      id,
      orgId,
      // No home — the `ephemeral` half of `packages_org_package_has_home`, the
      // constraint that otherwise requires every organization package to have
      // one. `home_space_id` exists to say who may WRITE a package through the
      // package routes, and a shadow row is never reachable from them; a home
      // would only make the run's space undeletable until the compaction sweep
      // removes the row (`ON DELETE RESTRICT`).
      homeSpaceId: null,
      type: "agent",
      source: "local",
      ephemeral: true,
      draftManifest: manifest as unknown as Record<string, unknown>,
      draftContent: prompt,
      createdBy,
      autoInstalled: false,
    });
  } catch (err) {
    // Extremely unlikely with a 128-bit UUID, but surface a clean error instead
    // of an opaque PK message.
    if (isUniqueViolation(err)) {
      // The pg driver error carries the constraint name and detail; the
      // message above deliberately does not, so attach it as `cause` rather
      // than drop it.
      throw new Error("Shadow package id collision — retry the request.", { cause: err });
    }
    throw err;
  }

  logger.debug("Inline shadow package inserted", { id, orgId });
  return id;
}

/**
 * Build a `LoadedPackage` from an already-inserted shadow row.
 *
 * A definition is its manifest + prompt. The declared skills are projected off
 * the manifest wherever they are needed (readiness gate; `RunPackageCatalog`
 * for the run's bundle), so nothing derived has to be threaded in here.
 */
export function buildShadowLoadedPackage(
  id: string,
  manifest: AgentManifest,
  prompt: string,
): LoadedPackage {
  return { id, manifest, prompt, source: "local" };
}

/**
 * Purge-on-failure. Called when the pipeline rejects BEFORE creating the
 * `runs` row — the shadow row would otherwise leak forever.
 *
 * Defensive guard: `runs.package_id` has `ON DELETE CASCADE`, so deleting
 * a shadow once any `runs` row references it would cascade-wipe the run
 * history. The pipeline contract is "return !ok without creating a runs
 * row", but we cannot rely on that invariant alone — any future refactor
 * could introduce a late failure path that inserts `runs` first and then
 * returns `!ok`. The pre-check below is a belt-and-suspenders: if a
 * `runs` row already points at this shadow, skip the delete entirely and
 * emit an error-level log so operators see the leak instead of losing
 * the history silently.
 *
 * After the pipeline has promoted the shadow into a tracked run, the
 * compaction worker (manifest/prompt NULL-out, row preserved) is the
 * only legitimate cleanup path.
 */
export async function deleteOrphanShadowPackage(id: string): Promise<void> {
  try {
    // Belt: refuse to delete if any run already references the shadow.
    // Cheap single-row probe — `runs.package_id` is indexed.
    const referencing = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.packageId, id))
      .limit(1);
    if (referencing.length > 0) {
      logger.error(
        "Refusing to delete inline shadow package with existing run references — pipeline invariant violated",
        { shadowId: id, referencingRunId: referencing[0]!.id },
      );
      return;
    }

    // Suspenders: scope the DELETE to ephemeral-only so any future
    // accidental call with a non-shadow id is a no-op instead of a wipe.
    await db.delete(packages).where(and(eq(packages.id, id), eq(packages.ephemeral, true)));
  } catch (err) {
    // Best-effort cleanup — log and move on. A leaked shadow is reclaimed
    // by the retention worker; a propagated error here would mask the
    // original pipeline failure the caller is already re-throwing.
    logger.warn("Failed to delete orphan shadow package", {
      id,
      error: getErrorMessage(err),
    });
  }
}
