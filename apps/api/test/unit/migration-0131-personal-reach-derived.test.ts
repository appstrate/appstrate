// SPDX-License-Identifier: Apache-2.0

/**
 * `0131_personal_reach_derived.sql` on the chain through `0130`: the default and auto-provisioned
 * CHECKs of `integration_oauth_clients` read `all_team_spaces` alone. Dropped columns are covered
 * by `migration-schema-parity.test.ts`.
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
  INSERT INTO packages (id,type) VALUES ('@ioc/gmail','integration');
`;

async function atFloor(seed: string, run: (pg: PGlite, sql: string) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(FIXTURE + seed);
    await run(pg, await migration());
  } finally {
    await pg.close();
  }
}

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
