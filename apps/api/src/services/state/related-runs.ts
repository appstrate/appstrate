// SPDX-License-Identifier: Apache-2.0

import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import type { RelatedRun } from "@appstrate/shared-types";

/**
 * The runs other runs' rows name, the one that launched each and the one it continues, by id and in
 * one read; none when `runIds` holds none.
 *
 * `readable` is the caller's own reach over `runs`: a run launched through the MCP server may have
 * its launcher in another space, and a run continue one of another member, so reading a run does not
 * grant reading either.
 */
export async function readRelatedRuns(
  readable: SQL,
  runIds: readonly (string | null)[],
): Promise<Map<string, RelatedRun>> {
  const ids = new Set(runIds.filter((id) => id !== null));
  if (ids.size === 0) return new Map();
  const named = await db
    .select({
      id: runs.id,
      runNumber: runs.runNumber,
      status: runs.status,
      spaceId: runs.spaceId,
      packageId: runs.packageId,
      agent_name: runs.agentName,
      package_ephemeral: packages.ephemeral,
    })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(and(inArray(runs.id, [...ids]), readable));
  return new Map(
    named.map((run) => [run.id, { ...run, package_ephemeral: run.package_ephemeral ?? false }]),
  );
}

/**
 * Those of `runIds`, runs that asked, that were answered, each with the run that did: the first that
 * continues it, those after it being the same answer given again. `null` where the caller may not
 * read that run, a chat message included.
 */
export async function readAnsweringRuns(
  orgId: string,
  readable: SQL,
  runIds: readonly string[],
): Promise<Map<string, string | null>> {
  if (runIds.length === 0) return new Map();
  const answers = await db
    .selectDistinctOn([runs.previousRunId], {
      asked: runs.previousRunId,
      id: runs.id,
      readable: sql<boolean>`coalesce(${readable}, false)`,
    })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), inArray(runs.previousRunId, [...runIds])))
    .orderBy(asc(runs.previousRunId), asc(runs.startedAt), asc(runs.id));
  return new Map(answers.map((run) => [run.asked!, run.readable ? run.id : null]));
}
