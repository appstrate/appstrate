// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db } from "../../helpers/db.ts";
import { statementsOf } from "../../helpers/query-plans.ts";

it("statementsOf records what `run` asks, never what the process asks meanwhile", async () => {
  const started = Promise.withResolvers<void>();
  const elsewhere = started.promise.then(() => db.execute(sql`SELECT 'elsewhere'`));
  const statements = await statementsOf(async () => {
    await db.execute(sql`SELECT 'first'`);
    started.resolve();
    await elsewhere;
    await db.execute(sql`SELECT 'last'`);
  });
  expect(statements.map((statement) => statement.sql)).toEqual(["SELECT 'first'", "SELECT 'last'"]);
});

it("statementsOf records the statements of a transaction when asked to", async () => {
  const run = () => db.transaction((tx) => tx.execute(sql`SELECT 'inside'`));
  expect(await statementsOf(run)).toEqual([]);
  const statements = await statementsOf(run, { inTransactions: true });
  expect(statements.map((statement) => statement.sql)).toEqual(["SELECT 'inside'"]);
});
