// SPDX-License-Identifier: Apache-2.0

/**
 * `0127_offer_reach.sql` on the chain through `0126` (what drizzle's one transaction holds when it
 * reaches `0127` from beta.74's `0125`; script `0069` ran before, at `0125`): refuses (and applies nothing) while an `available` offer or an
 * unflagged system offer row in a personal space remains; otherwise `on_by_default` becomes `all`
 * personal + all team spaces, `share_all_spaces` becomes `all_team_spaces`, and the CHECKs refuse
 * an unknown `personal_spaces` and an offer reaching nothing.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0126_integration_clients_and_model_connections";
const org = "01270000-0000-4000-a000-000000000001";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0127_offer_reach.sql", import.meta.url),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");
const ORG = `INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');`;
const USER = `INSERT INTO "user" (id, name, email) VALUES ('u-0127', 'U', 'u-0127@example.com');`;

/** A database migrated through `0126` holding `seed`, handed to `run`, then closed. */
async function atFloor(seed: string, run: (pg: PGlite, sql: string) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(seed);
    await run(pg, await migration());
  } finally {
    await pg.close();
  }
}
const apply = (pg: PGlite, sql: string) => pg.transaction((tx) => tx.exec(sql));

it("refuses to apply while an `available` offer remains, and applies nothing", () =>
  atFloor(
    `${ORG}
      INSERT INTO packages (id,type) VALUES ('@offer/a','skill'), ('@offer/b','skill');
      INSERT INTO org_package_offers (org_id,package_id,mode) VALUES
        ('${org}','@offer/a','available'), ('${org}','@offer/b','on_by_default');`,
    async (pg, sql) => {
      const refused = apply(pg, sql);
      await expect(refused).rejects.toThrow("1 offer(s) in the retired mode available");
      await expect(refused).rejects.toThrow("scripts/migration/0069-prepare-offer-reach.ts");
      expect(
        (await pg.query("SELECT package_id, mode FROM org_package_offers ORDER BY package_id"))
          .rows,
      ).toEqual([
        { package_id: "@offer/a", mode: "available" },
        { package_id: "@offer/b", mode: "on_by_default" },
      ]);
    },
  ));

it("refuses to apply while a system offer row in a personal space is not flagged", () =>
  atFloor(
    `${USER} ${ORG}
      INSERT INTO spaces (id, org_id, name, owner_user_id, visibility)
        VALUES ('spc_0127_mine', '${org}', 'Mine', 'u-0127', 'private');
      INSERT INTO packages (id, type, source, draft_manifest) VALUES
        ('@sys/plain', 'integration', 'system', '{"name": "@sys/plain", "_meta": {}}'),
        ('@sys/bound', 'integration', 'system',
          '{"name": "@sys/bound", "_meta": {"dev.appstrate/platform": {}}}');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
        ('spc_0127_mine', '@sys/plain', true, false), ('spc_0127_mine', '@sys/bound', true, false);`,
    async (pg, sql) => {
      await expect(apply(pg, sql)).rejects.toThrow(
        "1 system offer row(s) not flagged placed_by_offer",
      );
      await pg.exec(
        `UPDATE space_packages SET placed_by_offer = true WHERE package_id = '@sys/plain'`,
      );
      await apply(pg, sql);
    },
  ));

it("gives an `on_by_default` offer the whole organization and refuses an offer reaching nothing", () =>
  atFloor(
    `${USER} ${ORG}
      INSERT INTO packages (id,type) VALUES
        ('@offer/a','skill'), ('@offer/b','skill'), ('@offer/c','skill'), ('@offer/d','skill');
      INSERT INTO org_package_offers (org_id,package_id,mode) VALUES
        ('${org}','@offer/a','on_by_default'), ('${org}','@offer/b','on_by_default');
      INSERT INTO packages (id,type) VALUES ('@offer/integration','integration');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, share_all_spaces)
      VALUES ('01270000-0000-4000-a000-0000000000c1', '@offer/integration', 'primary', 'acct', '${org}',
        NULL, 'u-0127', 'x', 'Connexion', true);`,
    async (pg, sql) => {
      await pg.exec(sql);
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
      expect((await pg.query("SELECT all_team_spaces FROM integration_connections")).rows).toEqual([
        { all_team_spaces: true },
      ]);

      const insert = (pkg: string, personal: string, team: boolean) =>
        pg.exec(`INSERT INTO org_package_offers (org_id,package_id,personal_spaces,all_team_spaces)
          VALUES ('${org}','${pkg}','${personal}',${team})`);
      await expect(insert("@offer/c", "none", false)).rejects.toMatchObject({ code: "23514" });
      await expect(insert("@offer/c", "members", true)).rejects.toMatchObject({ code: "23514" });
      await insert("@offer/c", "admins", false);
      await insert("@offer/d", "none", true);
    },
  ));
