// SPDX-License-Identifier: Apache-2.0

/**
 * `0131_personal_reach_derived.sql` on the chain through `0130`. It refuses (and applies nothing)
 * while an offer reaches no team space, naming script `0071`. Otherwise `org_package_offers` loses
 * both axis columns and its CHECK (presence of the row is the offer), `integration_oauth_clients`
 * loses `all_personal_spaces`, and the default and auto-provisioned CHECKs read `all_team_spaces`
 * alone.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0130_drop_connection_shared_space_ids";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0131_personal_reach_derived.sql", import.meta.url),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");

async function refusal(
  run: () => Promise<unknown>,
): Promise<{ code?: string; message: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    return error as { code?: string; message: string };
  }
}

const org = "01310000-0000-4000-a000-000000000001";
const FIXTURE = `
  INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('spc_0131_home', '${org}', 'Home', true);
  INSERT INTO packages (id,type) VALUES ('@offer/a','skill'), ('@offer/b','skill'), ('@ioc/gmail','integration');
`;
const offer = (pkg: string, personal: boolean, team: boolean) =>
  `INSERT INTO org_package_offers (org_id,package_id,all_personal_spaces,all_team_spaces)
    VALUES ('${org}','${pkg}',${personal},${team});`;
const columns = async (pg: PGlite, table: string) =>
  (
    await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' ORDER BY 1`,
    )
  ).rows.map((r) => r.column_name);

async function atFloor(seed: string, run: (pg: PGlite, sql: string) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(FIXTURE + seed);
    await run(pg, await migration());
  } finally {
    await pg.close();
  }
}

it("refuses to apply while an offer reaches no team space, naming 0071, and applies nothing", () =>
  atFloor(`${offer("@offer/a", true, false)} ${offer("@offer/b", true, true)}`, async (pg, sql) => {
    const refused = pg.transaction((tx) => tx.exec(sql));
    await expect(refused).rejects.toThrow("1 offer(s) reach no team space");
    await expect(refused).rejects.toThrow("scripts/migration/0071-drop-personal-only-offers.ts");
    expect(await columns(pg, "org_package_offers")).toContain("all_personal_spaces");
    expect((await pg.query("SELECT 1 FROM org_package_offers")).rows).toHaveLength(2);
  }));

it("drops the axis columns and the reach CHECK of the offers, keeping the rows", () =>
  atFloor(offer("@offer/b", true, true), async (pg, sql) => {
    await pg.transaction((tx) => tx.exec(sql));
    expect(await columns(pg, "org_package_offers")).toEqual([
      "created_at",
      "offered_by",
      "org_id",
      "package_id",
    ]);
    expect(await columns(pg, "integration_oauth_clients")).not.toContain("all_personal_spaces");
    expect(await columns(pg, "integration_oauth_clients")).toContain("all_team_spaces");
    expect((await pg.query("SELECT package_id FROM org_package_offers")).rows).toEqual([
      { package_id: "@offer/b" },
    ]);
  }));

it("reads the default and auto-provisioned CHECKs on `all_team_spaces` alone", () =>
  atFloor("", async (pg, sql) => {
    await pg.transaction((tx) => tx.exec(sql));
    const insert = (teams: boolean, extra: string, values: string) => () =>
      pg.exec(`INSERT INTO integration_oauth_clients
        (org_id, all_team_spaces, integration_package_id, auth_key, client_id, client_secret_encrypted${extra})
        VALUES ('${org}', ${teams}, '@ioc/gmail', 'primary', 'c', 'x'${values})`);
    expect((await refusal(insert(false, ", is_default", ", true")))?.code).toBe("23514");
    expect(
      (await refusal(insert(false, ", auto_provisioned, issuer", ", true, 'https://as.example'")))
        ?.code,
    ).toBe("23514");
    expect(await refusal(insert(true, ", is_default", ", true"))).toBeNull();
    expect(await refusal(insert(false, "", ""))).toBeNull();
  }));
