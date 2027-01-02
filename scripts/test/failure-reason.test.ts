// SPDX-License-Identifier: Apache-2.0

/** What a data script prints of a failure: the database's own words, never a query nor its values. */

import { expect, it } from "bun:test";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { reasonOf } from "../migration/lib/failure-reason.ts";

it("is what the database said of a refused query", async () => {
  const refused = await db
    .execute(sql`SELECT r.no_such_column FROM runs r WHERE r.id = ${"a stored value"}`)
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(refused).toBeInstanceOf(DrizzleQueryError);
  expect(reasonOf(refused)).toBe("column r.no_such_column does not exist");
});

it("is the message of any other error", () => {
  expect(reasonOf(new Error("rows would be left"))).toBe("rows would be left");
});
