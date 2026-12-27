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
    /** Leaves out a listing older than the publication of this version, or of none when unknown. */
    sinceVersion?: string;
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
        input.sinceVersion === undefined
          ? undefined
          : gte(
              integrationToolSnapshots.listedAt,
              executor
                .select({ publishedAt: packageVersions.createdAt })
                .from(packageVersions)
                .where(
                  and(
                    eq(packageVersions.packageId, input.packageId),
                    eq(packageVersions.version, input.sinceVersion),
                  ),
                ),
            ),
      ),
    );
  if (connectionIds === undefined) return snapshots;
  const ofConnections = snapshots.filter((s) => s.connectionId !== null);
  return ofConnections.length > 0 ? ofConnections : snapshots;
}
