// SPDX-License-Identifier: Apache-2.0

/**
 * `0127_offer_reach.sql` on a database at `0126`: every released offer (`available` or
 * `on_by_default`, both of which reached every space) becomes `all` personal spaces + all team
 * spaces, `mode` is gone, and the two CHECKs refuse an unknown `personal_spaces` and an offer
 * reaching nothing. The connection flag `share_all_spaces` is renamed `all_team_spaces`, value kept.
 */

import { expect, it } from "bun:test";
import { journalPGlite } from "../helpers/journal.ts";

/** The SQLSTATE `sql` fails with; null if it lands. */
async function errorCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

it("gives every released offer the whole organization and refuses an offer reaching nothing", async () => {
  const pg = await journalPGlite({ through: "0126_integration_clients_and_model_connections" });
  const migration = await Bun.file(
    new URL("../../../../packages/db/drizzle/0127_offer_reach.sql", import.meta.url),
  ).text();
  const org = "01270000-0000-4000-a000-000000000001";
  try {
    await pg.exec(`
      INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');
      INSERT INTO packages (id,type) VALUES
        ('@offer/a','skill'), ('@offer/b','skill'), ('@offer/c','skill'), ('@offer/d','skill');
      INSERT INTO org_package_offers (org_id,package_id,mode) VALUES
        ('${org}','@offer/a','available'), ('${org}','@offer/b','on_by_default');
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
        VALUES ('u-0127', 'U', 'u-0127@example.com', true, now(), now());
      INSERT INTO packages (id,type) VALUES ('@offer/integration','integration');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, share_all_spaces)
      VALUES ('01270000-0000-4000-a000-0000000000c1', '@offer/integration', 'primary', 'acct', '${org}',
        NULL, 'u-0127', 'x', 'Connexion', true);
    `);
    await pg.exec(migration.replaceAll("--> statement-breakpoint", ""));

    expect(
      (
        await pg.query(
          "SELECT package_id, personal_spaces, all_team_spaces FROM org_package_offers ORDER BY package_id",
        )
      ).rows,
    ).toEqual([
      { package_id: "@offer/a", personal_spaces: "all", all_team_spaces: true },
      { package_id: "@offer/b", personal_spaces: "all", all_team_spaces: true },
    ]);
    const connectionColumns = (
      await pg.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'integration_connections'`,
      )
    ).rows.map((c) => c.column_name);
    expect(connectionColumns).toContain("all_team_spaces");
    expect(connectionColumns).not.toContain("share_all_spaces");
    expect((await pg.query("SELECT all_team_spaces FROM integration_connections")).rows).toEqual([
      { all_team_spaces: true },
    ]);
    const columns = (
      await pg.query<{ column_name: string; column_default: string | null }>(
        `SELECT column_name, column_default FROM information_schema.columns
         WHERE table_name = 'org_package_offers' ORDER BY column_name`,
      )
    ).rows;
    expect(columns.map((c) => c.column_name)).not.toContain("mode");
    // The DEFAULTs only carried the existing rows: every later insert states its reach.
    for (const name of ["personal_spaces", "all_team_spaces"]) {
      expect(columns.find((c) => c.column_name === name)).toEqual({
        column_name: name,
        column_default: null,
      });
    }

    const insert = (pkg: string, personal: string, team: boolean) => () =>
      pg.exec(`INSERT INTO org_package_offers (org_id,package_id,personal_spaces,all_team_spaces)
        VALUES ('${org}','${pkg}','${personal}',${team})`);
    expect(await errorCode(insert("@offer/c", "none", false))).toBe("23514");
    expect(await errorCode(insert("@offer/c", "members", true))).toBe("23514");
    expect(
      await errorCode(() =>
        pg.exec(`INSERT INTO org_package_offers (org_id,package_id,all_team_spaces)
      VALUES ('${org}','@offer/c',true)`),
      ),
    ).toBe("23502");
    expect(await errorCode(insert("@offer/c", "admins", false))).toBeNull();
    expect(await errorCode(insert("@offer/d", "none", true))).toBeNull();
  } finally {
    await pg.close();
  }
});
