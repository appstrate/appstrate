// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import type { OriginRun } from "@appstrate/shared-types";

/**
 * The runs that launched `rows`, by id, in one read; none when no row has one.
 *
 * `readable` is the caller's own reach over `runs`: a run launched through the MCP server may have
 * its launcher in another space, so reading a run does not grant reading its launcher.
 */
export async function readOriginRuns(
  readable: SQL,
  rows: readonly { originRunId: string | null }[],
): Promise<Map<string, OriginRun>> {
  const ids = new Set(rows.flatMap((row) => row.originRunId ?? []));
  if (ids.size === 0) return new Map();
  const launchers = await db
    .select({
      id: runs.id,
      runNumber: runs.runNumber,
      spaceId: runs.spaceId,
      packageId: runs.packageId,
      agent_name: runs.agentName,
      package_ephemeral: packages.ephemeral,
    })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(and(inArray(runs.id, [...ids]), readable));
  return new Map(
    launchers.map((run) => [run.id, { ...run, package_ephemeral: run.package_ephemeral ?? false }]),
  );
}
