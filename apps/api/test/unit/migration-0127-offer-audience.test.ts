// SPDX-License-Identifier: Apache-2.0

import { expect, it } from "bun:test";
import { journalPGlite } from "../helpers/journal.ts";

it("turns `available` offers into `on_by_default` and admits the two audience modes only", async () => {
  const pg = await journalPGlite({ through: "0126_integration_clients_and_model_connections" });
  const migration = await Bun.file(
    new URL("../../../../packages/db/drizzle/0127_offer_audience.sql", import.meta.url),
  ).text();
  const org = "01270000-0000-4000-a000-000000000001";
  const modes = async () =>
    (await pg.query("SELECT package_id, mode FROM org_package_offers ORDER BY package_id")).rows;
  try {
    await pg.exec(`
      INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');
      INSERT INTO packages (id,type) VALUES ('@offer/a','skill'), ('@offer/b','skill'), ('@offer/c','skill');
      INSERT INTO org_package_offers (org_id,package_id,mode) VALUES
        ('${org}','@offer/a','available'), ('${org}','@offer/b','on_by_default');
    `);
    await pg.exec(migration);
    expect(await modes()).toEqual([
      { package_id: "@offer/a", mode: "on_by_default" },
      { package_id: "@offer/b", mode: "on_by_default" },
    ]);
    await pg.exec(
      `INSERT INTO org_package_offers (org_id,package_id,mode) VALUES ('${org}','@offer/c','on_for_admins')`,
    );
    await expect(
      pg.exec(`UPDATE org_package_offers SET mode = 'available' WHERE package_id = '@offer/c'`),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pg.close();
  }
});
