// SPDX-License-Identifier: Apache-2.0

/**
 * Reading the stored tool snapshots of an integration. Apart from the writer
 * (`integration-tool-snapshots.ts`) so a reader does not depend on the review fan-out it triggers.
 */

import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import type { DbOrTx } from "../lib/db-helpers.ts";
import {
  integrationToolSnapshots,
  packageDistTags,
  packageVersions,
  type ToolSnapshotEntry,
} from "@appstrate/db/schema";

export interface ToolSnapshot {
  connectionId: string | null;
  listedAt: Date;
  truncated: boolean;
  tools: ToolSnapshotEntry[];
}

/**
 * Since when `version` is the integration's latest published one; `null` when another is. A stored
 * listing does not say its version: a local server's is that of the latest, recorded since then.
 */
export async function latestVersionSince(packageId: string, version: string): Promise<Date | null> {
  const [tag] = await db
    .select({ since: packageDistTags.updatedAt })
    .from(packageDistTags)
    .innerJoin(packageVersions, eq(packageVersions.id, packageDistTags.versionId))
    .where(
      and(
        eq(packageDistTags.packageId, packageId),
        eq(packageDistTags.tag, "latest"),
        eq(packageVersions.version, version),
      ),
    );
  return tag?.since ?? null;
}

interface SnapshotTargets {
  orgId: string;
  /**
   * A connection's target, or `null` for the shared one; absent, every target. Named beside
   * connections, the shared target stands in for them only when none of them has a snapshot.
   */
  connectionIds?: readonly (string | null)[];
  /** Leaves out a listing made before it. */
  since?: Date;
}

/** The snapshots of each of `packageIds` in the org; one with none is absent. */
export async function readToolSnapshotsOf(
  { orgId, packageIds, connectionIds, since }: SnapshotTargets & { packageIds: readonly string[] },
  executor: DbOrTx = db,
): Promise<Map<string, ToolSnapshot[]>> {
  const connections = connectionIds?.filter((id) => id !== null) ?? [];
  const rows = await executor
    .select({
      packageId: integrationToolSnapshots.packageId,
      connectionId: integrationToolSnapshots.connectionId,
      listedAt: integrationToolSnapshots.listedAt,
      truncated: integrationToolSnapshots.truncated,
      tools: integrationToolSnapshots.tools,
    })
    .from(integrationToolSnapshots)
    .where(
      and(
        eq(integrationToolSnapshots.orgId, orgId),
        inArray(integrationToolSnapshots.packageId, [...packageIds]),
        connectionIds &&
          or(
            inArray(integrationToolSnapshots.connectionId, connections),
            connectionIds.includes(null)
              ? isNull(integrationToolSnapshots.connectionId)
              : undefined,
          ),
        since && gte(integrationToolSnapshots.listedAt, since),
      ),
    );
  const byPackage = Map.groupBy(rows, (row) => row.packageId);
  if (connectionIds === undefined) return byPackage;
  return new Map(
    [...byPackage].map(([id, snapshots]) => {
      const ofConnections = snapshots.filter((s) => s.connectionId !== null);
      return [id, ofConnections.length > 0 ? ofConnections : snapshots];
    }),
  );
}

/** {@link readToolSnapshotsOf} of one integration. */
export const readToolSnapshots = async (
  { packageId, ...targets }: SnapshotTargets & { packageId: string },
  executor?: DbOrTx,
): Promise<ToolSnapshot[]> =>
  (await readToolSnapshotsOf({ ...targets, packageIds: [packageId] }, executor)).get(packageId) ??
  [];
