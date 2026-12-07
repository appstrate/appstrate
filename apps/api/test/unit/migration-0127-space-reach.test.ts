// SPDX-License-Identifier: Apache-2.0

/**
 * `0127_space_reach.sql` on the chain through `0126` (script `0069` and `0070` ran before, at
 * `0125`). It refuses (and applies nothing) while an `available` offer, an unflagged system offer
 * row in a personal space, or a platform client adopted by both an org and its default space
 * remains. Otherwise `on_by_default` becomes `all` personal + all team spaces, `share_all_spaces`
 * becomes `all_team_spaces`, an org-tier OAuth client is homed in its org's default space and
 * reaches every space, and the CHECKs and FKs refuse an unknown or empty reach.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0126_integration_clients_and_model_connections";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0127_space_reach.sql", import.meta.url),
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

// Offers and connections.
const org = "01270000-0000-4000-a000-000000000001";
const ORG = `INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');`;
const USER = `INSERT INTO "user" (id, name, email) VALUES ('u-0127', 'U', 'u-0127@example.com');`;

// OAuth clients.
const oauthOrg = "01270000-0000-4000-a000-000000000002";
const otherOrg = "01270000-0000-4000-a000-000000000003";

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

const FIXTURE = `
  INSERT INTO organizations (id,name,slug) VALUES ('${oauthOrg}','Fixtures','fixtures'), ('${otherOrg}','Other','other');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('spc_0127_default', '${oauthOrg}', 'Default', true),
    ('spc_0127_team', '${oauthOrg}', 'Team', false),
    ('spc_0127_other', '${otherOrg}', 'Other default', true);
  INSERT INTO packages (id,type) VALUES ('@ioc/gmail','integration');
`;

it("refuses to apply while an org and its default space both adopted a platform client", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, system_client_ref, client_secret_encrypted)
      VALUES
        ('${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'google', ''),
        ('${oauthOrg}', 'spc_0127_default', '@ioc/gmail', 'primary', 'google', '');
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

it("homes an org client in the default space with the whole organization as reach", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES
        ('01270000-0000-4000-a000-0000000000a1', '${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'org-app', 'x', true),
        ('01270000-0000-4000-a000-0000000000a2', '${oauthOrg}', 'spc_0127_team', '@ioc/gmail', 'primary', 'team-app', 'x', false);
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
        home_space_id: "spc_0127_default",
        personal_spaces: "all",
        all_team_spaces: true,
        is_default: true,
      },
      {
        client_id: "team-app",
        home_space_id: "spc_0127_team",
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
            `('${oauthOrg}', 'spc_0127_team', 'all', false, '@ioc/gmail', 'primary', 'd', 'x', true, false)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A machine client confined to its home.
    expect(
      (
        await refusal(
          insert(
            `('${oauthOrg}', 'spc_0127_team', 'none', false, '@ioc/gmail', 'primary', 'm', 'x', false, true)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A home in another organization.
    expect(
      (
        await refusal(
          insert(
            `('${oauthOrg}', 'spc_0127_other', 'none', false, '@ioc/gmail', 'primary', 'h', 'x', false, false)`,
          ),
        )
      )?.code,
    ).toBe("23503");
    // An unknown personal-spaces value.
    expect(
      (
        await refusal(
          insert(
            `('${oauthOrg}', 'spc_0127_team', 'admins', false, '@ioc/gmail', 'primary', 'p', 'x', false, false)`,
          ),
        )
      )?.code,
    ).toBe("23514");
    // A chosen space must be of the client's org.
    expect(
      (
        await refusal(() =>
          pg.exec(`INSERT INTO integration_oauth_client_spaces (client_id, space_id, org_id)
            VALUES ('01270000-0000-4000-a000-0000000000a2', 'spc_0127_other', '${oauthOrg}')`),
        )
      )?.code,
    ).toBe("23503");
    // A home in use cannot be deleted out from under its client.
    expect(
      (await refusal(() => pg.exec(`DELETE FROM spaces WHERE id = 'spc_0127_team'`)))?.code,
    ).toBe("23001");
  } finally {
    await pg.close();
  }
});
