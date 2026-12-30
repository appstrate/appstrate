// SPDX-License-Identifier: Apache-2.0

/**
 * What the statements a function runs read of a table, by the plan Postgres executes for each: a
 * query that answers the same rows after walking the whole table differs in nothing else.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { spyOn } from "bun:test";
import { sql } from "drizzle-orm";
import type { PgSession } from "drizzle-orm/pg-core";
import { db, toRows } from "@appstrate/db/client";

interface PlanNode {
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

/** What every statement of `database` goes through. */
export const sessionOf = (database: object) =>
  (database as { _: { session: PgSession } })._.session;

/**
 * What the root client's session and those of its transactions inherit. A spy goes here: one on a
 * session would hide this from it, even once restored.
 */
export const everySession: PgSession = Object.getPrototypeOf(sessionOf(db));

/**
 * The statements `run` prepares, in order, in its transactions too. Not those of the process's
 * periodic jobs, which come at any moment.
 */
export async function statementsOf(
  run: () => Promise<unknown>,
): Promise<{ sql: string; params: unknown[] }[]> {
  const prepare = everySession.prepareQuery;
  const within = new AsyncLocalStorage<true>();
  const statements: Parameters<typeof prepare>[0][] = [];
  const prepared = spyOn(everySession, "prepareQuery").mockImplementation(function (
    this: PgSession,
    ...given
  ) {
    if (within.getStore()) statements.push(given[0]);
    return prepare.apply(this, given) as never;
  });
  try {
    await within.run(true, run);
    return statements;
  } finally {
    prepared.mockRestore();
  }
}

/**
 * The rows of `table` read by the SELECTs `run` executes, run once more each.
 * Without sequential scans, which a table of a test's size earns whatever the query: one no index
 * serves still walks it whole, by its primary key.
 */
export async function rowsRead(table: string, run: () => Promise<unknown>): Promise<number> {
  await db.execute(sql`ANALYZE`);
  const queries = await statementsOf(run);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    let read = 0;
    for (const query of queries) {
      const explain = { ...query, sql: `EXPLAIN (ANALYZE, FORMAT JSON) ${query.sql}` };
      const [row] = toRows<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        (await sessionOf(tx).prepareQuery(explain, undefined, undefined, false).execute()) as never,
      );
      read += nodesOf(row!["QUERY PLAN"][0].Plan)
        .filter((node) => node["Relation Name"] === table)
        .reduce(
          (sum, node) =>
            sum +
            (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"],
          0,
        );
    }
    return read;
  });
}
