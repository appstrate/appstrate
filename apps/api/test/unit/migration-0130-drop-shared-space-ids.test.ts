// SPDX-License-Identifier: Apache-2.0

/**
 * `0130_drop_connection_shared_space_ids.sql` on the chain through `0129`. It refuses (and applies
 * nothing) while a connection still holds an entry in `shared_space_ids`, script `0044`'s; once the
 * column is empty it drops the column, adds the nullable `runs.run_size` held by its CHECK, and
 * adds the `connection_out_of_client_reach` schedule disabled reason.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0129_org_package_settings";
const migration = async () =>
  (
    await Bun.file(
      new URL(
        "../../../../packages/db/drizzle/0130_drop_connection_shared_space_ids.sql",
        import.meta.url,
      ),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");

const org = "01300000-0000-4000-a000-000000000001";
const SEED = `
  INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Fixtures', 'fixtures');
  INSERT INTO "user" (id, name, email) VALUES ('u-0130', 'U', 'u-0130@example.com');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('spc_0130', '${org}', 'Home', true);
  INSERT INTO packages (id, type) VALUES ('@test/gmail-0130', 'integration');
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
     credentials_encrypted, label, shared_space_ids)
  VALUES ('01300000-0000-4000-a000-0000000000c1', '@test/gmail-0130', 'primary', 'acct', '${org}',
    'spc_0130', 'u-0130', 'x', 'Connexion', ARRAY['spc_0130']);`;

async function atFloor(run: (pg: PGlite, sql: string) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(SEED);
    await run(pg, await migration());
  } finally {
    await pg.close();
  }
}
const apply = (pg: PGlite, sql: string) => pg.transaction((tx) => tx.exec(sql));

it("refuses to apply while a connection still holds a shared space id, naming script 0044", () =>
  atFloor(async (pg, sql) => {
    const refused = apply(pg, sql);
    await expect(refused).rejects.toThrow("1 connection(s) still hold space ids");
    await expect(refused).rejects.toThrow("scripts/migration/0044-connection-shares.ts");
    const { rows } = await pg.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_name = 'integration_connections' AND column_name = 'shared_space_ids'`,
    );
    expect(rows).toEqual([{ n: 1 }]);
  }));

it("drops the column and its CHECKs, records run_size under its CHECK, and adds the disabled reason", () =>
  atFloor(async (pg, sql) => {
    await pg.exec("UPDATE integration_connections SET shared_space_ids = '{}'");
    await apply(pg, sql);
    const { rows } = await pg.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'integration_connections'::regclass
         AND conname IN ('integration_connections_end_user_not_shared', 'integration_connections_space_shares_own')`,
    );
    expect(rows).toEqual([]);
    expect(
      (
        await pg.query(
          `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'integration_connections' AND column_name = 'shared_space_ids'`,
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    expect(
      (
        await pg.query(
          `SELECT convalidated FROM pg_constraint WHERE conname = 'runs_run_size_valid'`,
        )
      ).rows,
    ).toEqual([{ convalidated: true }]);
    expect(
      (
        await pg.query(
          `SELECT 'connection_out_of_client_reach'::schedule_disabled_reason::text AS reason`,
        )
      ).rows,
    ).toEqual([{ reason: "connection_out_of_client_reach" }]);
    const { rows: defs } = await pg.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'runs_run_size_valid'`,
    );
    expect(defs[0]!.def).toContain("'xl'");
  }));
