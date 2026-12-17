// SPDX-License-Identifier: Apache-2.0

/**
 * Reading the stored tool snapshots of a remote integration. Apart from the writer
 * (`integration-tool-snapshots.ts`) so a reader does not depend on the review fan-out it triggers.
 */

import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { integrationToolSnapshots, type ToolSnapshotEntry } from "@appstrate/db/schema";

export interface ToolSnapshot {
  connectionId: string | null;
  listedAt: Date;
  truncated: boolean;
  tools: ToolSnapshotEntry[];
}

/**
 * The snapshots of the integration in the org: of the targets `connectionIds` names (a
 * connection's, or `null` for the shared one), or of every target when it is absent.
 */
export async function readToolSnapshots(
  input: {
    orgId: string;
    packageId: string;
    connectionIds?: readonly (string | null)[];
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
  return executor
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
      ),
    );
}
