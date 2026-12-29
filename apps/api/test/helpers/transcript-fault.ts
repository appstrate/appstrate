// SPDX-License-Identifier: Apache-2.0

/**
 * Fault injection for `transcript_entries` writes: a `BEFORE INSERT` trigger makes every INSERT
 * whose entry's JSON text contains a marker fail with a chosen SQLSTATE. The failure is a genuine
 * Postgres error travelling through Drizzle, so callers exercise the real error-classification
 * path — a transient code (`40001`, `08006`) must roll back, a row-value code (`22xxx`, `23514`)
 * claims the sequence with an `event_rejected` step. Works under PGlite (tier 0) and Postgres.
 *
 * `once`: the first such INSERT alone fails, and its retry goes through. A sequence counts them, which
 * the rollback of the failed transaction does not undo.
 *
 * Always pair with {@link clearTranscriptFault} in a `finally`/`afterEach`: the trigger lives on
 * the shared test database and would poison later tests.
 */

import { sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";

const NAME = "_test_transcript_fault";

export async function failTranscriptInsert(
  marker: string,
  sqlState: string,
  { once = false }: { once?: boolean } = {},
): Promise<void> {
  if (!/^[0-9A-Z]{5}$/.test(sqlState)) throw new Error(`not a SQLSTATE: ${sqlState}`);
  if (!/^[A-Za-z0-9_]+$/.test(marker)) throw new Error(`not a plain marker: ${marker}`);
  await db.execute(sql.raw(`CREATE SEQUENCE IF NOT EXISTS ${NAME}_seq`));
  await db.execute(sql.raw(`ALTER SEQUENCE ${NAME}_seq RESTART WITH 1`));
  await db.execute(
    sql.raw(`CREATE OR REPLACE FUNCTION ${NAME}() RETURNS trigger AS $$
      BEGIN
        IF strpos(NEW.entry::text, '${marker}') > 0
          AND (nextval('${NAME}_seq') = 1 OR NOT ${once}) THEN
          RAISE EXCEPTION 'injected transcript fault' USING ERRCODE = '${sqlState}';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
  );
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${NAME} ON transcript_entries`));
  await db.execute(
    sql.raw(`CREATE TRIGGER ${NAME} BEFORE INSERT ON transcript_entries
      FOR EACH ROW EXECUTE FUNCTION ${NAME}()`),
  );
}

/** Idempotent: safe to call when no fault is installed. */
export async function clearTranscriptFault(): Promise<void> {
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${NAME} ON transcript_entries`));
  await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${NAME}()`));
  await db.execute(sql.raw(`DROP SEQUENCE IF EXISTS ${NAME}_seq`));
}
