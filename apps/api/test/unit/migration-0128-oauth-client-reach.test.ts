// SPDX-License-Identifier: Apache-2.0

/**
 * `0128_oauth_client_reach.sql` on a database at `0127`: an org-tier client (`space_id` NULL) is
 * homed in its org's default space and reaches every space; a space client keeps its space as its
 * home and reaches nothing more. The CHECKs refuse a default or a machine client that does not reach
 * every space, and the composite FK a home in another org. A platform client adopted by both an
 * organization and its default space, or a machine client at a space tier, makes the whole
 * migration fail, naming script `0070`; a space client still flagged default, naming `0065`.
 */

import { expect, it } from "bun:test";
import { journalPGlite } from "../helpers/journal.ts";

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

const FLOOR = "0127_offer_reach";
const org = "01280000-0000-4000-a000-000000000001";
const other = "01280000-0000-4000-a000-000000000002";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0128_oauth_client_reach.sql", import.meta.url),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");

const FIXTURE = `
  INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures'), ('${other}','Other','other');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('spc_0128_default', '${org}', 'Default', true),
    ('spc_0128_team', '${org}', 'Team', false),
    ('spc_0128_other', '${other}', 'Other default', true);
  INSERT INTO packages (id,type) VALUES ('@ioc/gmail','integration');
`;

it("refuses to apply while an org and its default space both adopted a platform client", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, system_client_ref, client_secret_encrypted)
      VALUES
        ('${org}', NULL, '@ioc/gmail', 'primary', 'google', ''),
        ('${org}', 'spc_0128_default', '@ioc/gmail', 'primary', 'google', '');
    `);
    const message = (
      await refusal(async () => pg.transaction(async (tx) => tx.exec(await migration())))
    )?.message;
    expect(message).toContain("1 platform client(s) adopted by both");
    expect(message).toContain("scripts/migration/0070-prepare-oauth-client-homes.ts");
    expect(
      (
        await pg.query(
          "SELECT count(*)::int AS n FROM integration_oauth_clients WHERE space_id IS NULL",
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
  } finally {
    await pg.close();
  }
});

it("refuses to apply while a space client is still flagged default, naming script 0065", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES ('${org}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-app', 'x', true);
    `);
    const message = (
      await refusal(async () => pg.transaction(async (tx) => tx.exec(await migration())))
    )?.message;
    expect(message).toContain("1 space client(s) still flagged default");
    expect(message).toContain("scripts/migration/0065-explicit-oauth-client-defaults.ts");
  } finally {
    await pg.close();
  }
});

it("homes an org client in the default space with the whole organization as reach", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES
        ('01280000-0000-4000-a000-0000000000a1', '${org}', NULL, '@ioc/gmail', 'primary', 'org-app', 'x', true),
        ('01280000-0000-4000-a000-0000000000a2', '${org}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-app', 'x', false);
    `);
    await pg.exec(await migration());
    expect(
      (
        await pg.query(
          "SELECT client_id, home_space_id, personal_spaces, all_team_spaces, is_default FROM integration_oauth_clients ORDER BY client_id",
        )
      ).rows,
    ).toEqual([
      {
        client_id: "org-app",
        home_space_id: "spc_0128_default",
        personal_spaces: "all",
        all_team_spaces: true,
        is_default: true,
      },
      {
        client_id: "team-app",
        home_space_id: "spc_0128_team",
        personal_spaces: "none",
        all_team_spaces: false,
        is_default: false,
      },
    ]);

    const insert = (values: string) => () =>
      pg.exec(`INSERT INTO integration_oauth_clients
        (org_id, home_space_id, personal_spaces, all_team_spaces, integration_package_id, auth_key,
         client_id, client_secret_encrypted, is_default, auto_provisioned)
        VALUES ${values}`);
    // A default that does not reach every space.
    expect(
      (
        await refusal(
          insert(
            `('${org}', 'spc_0128_team', 'all', false, '@ioc/gmail', 'primary', 'd', 'x', true, false)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A machine client confined to its home.
    expect(
      (
        await refusal(
          insert(
            `('${org}', 'spc_0128_team', 'none', false, '@ioc/gmail', 'primary', 'm', 'x', false, true)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A home in another organization.
    expect(
      (
        await refusal(
          insert(
            `('${org}', 'spc_0128_other', 'none', false, '@ioc/gmail', 'primary', 'h', 'x', false, false)`,
          ),
        )
      )?.code,
    ).toBe("23503");
    // An unknown personal-spaces value.
    expect(
      (
        await refusal(
          insert(
            `('${org}', 'spc_0128_team', 'admins', false, '@ioc/gmail', 'primary', 'p', 'x', false, false)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A chosen space must be of the client's org.
    expect(
      (
        await refusal(() =>
          pg.exec(`INSERT INTO integration_oauth_client_spaces (client_id, space_id, org_id)
            VALUES ('01280000-0000-4000-a000-0000000000a2', 'spc_0128_other', '${org}')`),
        )
      )?.code,
    ).toBe("23503");
    // A home in use cannot be deleted out from under its client.
    expect(
      (await refusal(() => pg.exec(`DELETE FROM spaces WHERE id = 'spc_0128_team'`)))?.code,
    ).toBe("23001");
  } finally {
    await pg.close();
  }
});
