// SPDX-License-Identifier: Apache-2.0

/**
 * `0134_drop_oauth_client_space_id.sql` on the chain through `0133`. It refuses (and applies
 * nothing) while an OAuth client still holds a former space tier in `space_id`, script `0070`'s;
 * once every row is NULL there it drops the column and its foreign key.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0133_integration_connection_reconnected_at";
const migration = async () =>
  (
    await Bun.file(
      new URL(
        "../../../../packages/db/drizzle/0134_drop_oauth_client_space_id.sql",
        import.meta.url,
      ),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");

const org = "01340000-0000-4000-a000-000000000001";
const SEED = `
  INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Fixtures', 'fixtures');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('spc_0134', '${org}', 'Home', true);
  INSERT INTO packages (id, type) VALUES ('@test/gmail-0134', 'integration');
  INSERT INTO integration_oauth_clients
    (org_id, space_id, all_team_spaces, integration_package_id, auth_key, client_id,
     client_secret_encrypted)
  VALUES ('${org}', 'spc_0134', true, '@test/gmail-0134', 'primary', 'c', 'x');`;

const columnCount = async (pg: PGlite) =>
  (
    await pg.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_name = 'integration_oauth_clients' AND column_name = 'space_id'`,
    )
  ).rows;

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

it("refuses to apply while a client still holds a former space tier, naming script 0070 at beta.75", () =>
  atFloor(async (pg, sql) => {
    const refused = apply(pg, sql);
    await expect(refused).rejects.toThrow("1 OAuth client(s) still hold a former space tier");
    await expect(refused).rejects.toThrow(
      "scripts/migration/0070-settle-space-reach.ts --apply from the release tag v1.0.0-beta.75",
    );
    expect(await columnCount(pg)).toEqual([{ n: 1 }]);
  }));

it("drops the column and its foreign key once every former tier is settled", () =>
  atFloor(async (pg, sql) => {
    await pg.exec("UPDATE integration_oauth_clients SET space_id = NULL");
    await apply(pg, sql);
    expect(await columnCount(pg)).toEqual([{ n: 0 }]);
    const { rows } = await pg.query(
      `SELECT conname FROM pg_constraint
       WHERE conname = 'integration_oauth_clients_space_id_spaces_id_fk'`,
    );
    expect(rows).toEqual([]);
    expect((await pg.query(`SELECT client_id FROM integration_oauth_clients`)).rows).toEqual([
      { client_id: "c" },
    ]);
  }));
