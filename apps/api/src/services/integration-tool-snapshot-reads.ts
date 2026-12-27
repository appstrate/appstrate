// SPDX-License-Identifier: Apache-2.0

/**
 * Reading the stored tool snapshots of an integration. Apart from the writer
 * (`integration-tool-snapshots.ts`) so a reader does not depend on the review fan-out it triggers.
 */

import { and, eq, gte, inArray, isNull, or, type SQL } from "drizzle-orm";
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

/**
 * The snapshots of the integration in the org: of the targets `connectionIds` names, or of every
 * target when it is absent.
 */
export async function readToolSnapshots(
  input: {
    orgId: string;
    packageId: string;
    /**
     * A connection's target, or `null` for the shared one. Named beside connections, the shared
     * target stands in for them only when none of them has a snapshot.
     */
    connectionIds?: readonly (string | null)[];
    /** Leaves out a listing made before it. */
    since?: Date;
  },
  executor: DbOrTx = db,
): Promise<ToolSnapshot[]> {
  const { connectionIds } = input;
  let targets: SQL | undefined;
  if (connectionIds !== undefined) {
    const connections = connectionIds.filter((id): id is string => id !== null);
    targets = or(
      ...(connections.length > 0
        ? [inArray(integrationToolSnapshots.connectionId, connections)]
        : []),
      ...(connectionIds.includes(null) ? [isNull(integrationToolSnapshots.connectionId)] : []),
    );
    if (!targets) return [];
  }
  const snapshots = await executor
    .select({
      connectionId: integrationToolSnapshots.connectionId,
      listedAt: integrationToolSnapshots.listedAt,
      truncated: integrationToolSnapshots.truncated,
      tools: integrationToolSnapshots.tools,
    })
    .from(integrationToolSnapshots)
    .where(
      and(
        eq(integrationToolSnapshots.orgId, input.orgId),
        eq(integrationToolSnapshots.packageId, input.packageId),
        targets,
        input.since && gte(integrationToolSnapshots.listedAt, input.since),
      ),
    );
  if (connectionIds === undefined) return snapshots;
  const ofConnections = snapshots.filter((s) => s.connectionId !== null);
  return ofConnections.length > 0 ? ofConnections : snapshots;
}
