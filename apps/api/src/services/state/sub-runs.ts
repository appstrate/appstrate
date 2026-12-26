// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { worstPricingStatus } from "@appstrate/db/worst-pricing-status";
import { runs } from "@appstrate/db/schema";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import type { SubRunsSummary } from "@appstrate/shared-types";

/** The columns of a run {@link runSums} adds up. */
export const summedRunColumns = {
  status: runs.status,
  cost: runs.cost,
  cost_pricing_status: runs.costPricingStatus,
  tool_call_count: runs.toolCallCount,
};

/** How many runs, over rows of {@link summedRunColumns}. */
export const runCounts = sql`
  count(*)::int AS total,
  (count(*) FILTER (WHERE ${inArray(sql`status`, [...activeRunStatusValues])}))::int AS active,
  (count(*) FILTER (WHERE status IN ('failed', 'timeout')))::int AS failed`;

/** What they cost, over the same rows. */
export const runCosts = sql`
  sum(cost) AS cost,
  ${worstPricingStatus(sql`cost_pricing_status`)} AS cost_pricing_status`;

/** The select list of a `SubRunsSummary`, over the same rows. */
export const runSums = sql`
  ${runCounts},
  ${runCosts},
  -- sum() skips a NULL: one run not recorded makes the total unknown.
  CASE WHEN count(tool_call_count) = count(*) THEN coalesce(sum(tool_call_count), 0)::int END
    AS tool_call_count`;

/**
 * The CTEs, of a `WITH RECURSIVE`, that end in `sub_runs`: the runs below each run of `above`, a CTE
 * before them with an `id` and a `root_run_id`. One row per run and `above_id` it is below.
 *
 * A root's are the members naming it (`root_run_id`), so one whose parent was deleted still counts;
 * a member's are read down the parent edge. Only the trees of `above` are read, whole and once: a
 * run launched through the MCP server belongs to none, and is below no run. The caller has read
 * `above`: a sub-run has its parent's actor, and its space unless a run of a personal space, which
 * that actor alone reads, launched it in another.
 */
export function subRunsOf(orgId: string, above: SQL): SQL {
  const members = db
    .select({
      id: runs.id,
      origin_run_id: runs.originRunId,
      root_run_id: runs.rootRunId,
      ...summedRunColumns,
    })
    .from(runs)
    .where(
      and(
        eq(runs.orgId, orgId),
        inArray(runs.rootRunId, sql`(SELECT coalesce(root_run_id, id) FROM ${above})`),
      ),
    );
  return sql`
    members AS MATERIALIZED ${members},
    below AS (
      SELECT origin_run_id AS above_id, members.* FROM members
      WHERE origin_run_id IN (SELECT id FROM ${above} WHERE root_run_id IS NOT NULL)
      UNION ALL
      SELECT below.above_id, members.* FROM members JOIN below ON members.origin_run_id = below.id
    ),
    sub_runs AS (
      SELECT * FROM below
      UNION ALL
      SELECT root_run_id, members.* FROM members
      WHERE root_run_id IN (SELECT id FROM ${above} WHERE root_run_id IS NULL)
    )`;
}

/** What the runs below each run of `ids` add up to, in one read; a run with none below it is absent. */
export async function readSubRuns(
  orgId: string,
  ids: readonly string[],
): Promise<Map<string, SubRunsSummary>> {
  if (ids.length === 0) return new Map();
  const above = db
    .select({ id: runs.id, root_run_id: runs.rootRunId })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, [...ids])));
  const summaries = toRows<SubRunsSummary & { above_id: string }>(
    await db.execute(sql`
      WITH RECURSIVE above AS ${above}, ${subRunsOf(orgId, sql`above`)}
      SELECT above_id, ${runSums} FROM sub_runs GROUP BY above_id`),
  );
  return new Map(summaries.map(({ above_id, ...summary }) => [above_id, summary]));
}
