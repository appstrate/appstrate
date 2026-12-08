// SPDX-License-Identifier: Apache-2.0

/**
 * `0128_space_reach.sql` on the chain through `0127` (script `0069` ran before, at `0125`). It
 * refuses (and applies nothing) while, in `0069`'s scope, an `available` offer, two adoptions of one
 * platform client in an organization (any tiers), a user's connection scoped to the space whose own
 * client minted it, or an auto-provisioned client flagged default remains; and, below the upgrade
 * floor, while a space-tier auto-provisioned or default client remains. An explicit team
 * placement of an offered package, a team share of a connection shared with all spaces, an
 * unflagged system row in a personal space and a client's former space tier are `0070`'s, after
 * it. Otherwise `on_by_default` becomes all personal + all team spaces, `share_all_spaces` becomes
 * `all_team_spaces`, every OAuth client reaches every space and keeps `space_id`, and the CHECKs,
 * FKs and unique indexes refuse an unknown or empty reach and a second adoption.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0127_space_package_run_size";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0128_space_reach.sql", import.meta.url),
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
const org = "01280000-0000-4000-a000-000000000001";
const ORG = `INSERT INTO organizations (id,name,slug) VALUES ('${org}','Fixtures','fixtures');`;
const USER = `INSERT INTO "user" (id, name, email) VALUES ('u-0128', 'U', 'u-0128@example.com');`;

// OAuth clients.
const oauthOrg = "01280000-0000-4000-a000-000000000002";
const otherOrg = "01280000-0000-4000-a000-000000000003";

/** A database migrated through `0127` holding `seed`, handed to `run`, then closed. */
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
      await expect(refused).rejects.toThrow("scripts/migration/0069-prepare-space-reach.ts");
      expect(
        (await pg.query("SELECT package_id, mode FROM org_package_offers ORDER BY package_id"))
          .rows,
      ).toEqual([
        { package_id: "@offer/a", mode: "available" },
        { package_id: "@offer/b", mode: "on_by_default" },
      ]);
    },
  ));

it("applies with the rows script 0070 settles after it, and leaves them as they are", () =>
  atFloor(
    `${USER} ${ORG}
      INSERT INTO spaces (id, org_id, name, is_default) VALUES
        ('spc_0128_home', '${org}', 'Home', true), ('spc_0128_team', '${org}', 'Team', false);
      INSERT INTO spaces (id, org_id, name, owner_user_id, visibility)
        VALUES ('spc_0128_mine', '${org}', 'Mine', 'u-0128', 'private');
      INSERT INTO packages (id, type, source, draft_manifest)
        VALUES ('@sys/plain', 'integration', 'system', '{"name": "@sys/plain", "_meta": {}}');
      INSERT INTO packages (id, org_id, type, home_space_id)
        VALUES ('@offer/placed', '${org}', 'skill', 'spc_0128_home');
      INSERT INTO org_package_offers (org_id, package_id, mode)
        VALUES ('${org}', '@offer/placed', 'on_by_default');
      INSERT INTO space_packages (space_id, package_id, enabled, placed_by_offer) VALUES
        ('spc_0128_mine', '@sys/plain', true, false), ('spc_0128_team', '@offer/placed', true, false);
      INSERT INTO packages (id, type) VALUES ('@offer/integration', 'integration');
      INSERT INTO integration_connections
        (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
         credentials_encrypted, label, share_all_spaces)
      VALUES ('01280000-0000-4000-a000-0000000000c2', '@offer/integration', 'primary', 'acct', '${org}',
        NULL, 'u-0128', 'x', 'Connexion', true);
      INSERT INTO integration_connection_shares (connection_id, org_id, space_id)
        VALUES ('01280000-0000-4000-a000-0000000000c2', '${org}', 'spc_0128_team');`,
    async (pg, sql) => {
      await apply(pg, sql);
      expect(
        (await pg.query("SELECT package_id, placed_by_offer FROM space_packages ORDER BY 1")).rows,
      ).toEqual([
        { package_id: "@offer/placed", placed_by_offer: false },
        { package_id: "@sys/plain", placed_by_offer: false },
      ]);
      expect((await pg.query("SELECT space_id FROM integration_connection_shares")).rows).toEqual([
        { space_id: "spc_0128_team" },
      ]);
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
      VALUES ('01280000-0000-4000-a000-0000000000c1', '@offer/integration', 'primary', 'acct', '${org}',
        NULL, 'u-0128', 'x', 'Connexion', true);`,
    async (pg, sql) => {
      await pg.exec(sql);
      expect(
        (
          await pg.query(
            "SELECT package_id, all_personal_spaces, all_team_spaces FROM org_package_offers ORDER BY package_id",
          )
        ).rows,
      ).toEqual([
        { package_id: "@offer/a", all_personal_spaces: true, all_team_spaces: true },
        { package_id: "@offer/b", all_personal_spaces: true, all_team_spaces: true },
      ]);
      expect((await pg.query("SELECT all_team_spaces FROM integration_connections")).rows).toEqual([
        { all_team_spaces: true },
      ]);

      const insert = (pkg: string, personal: boolean, team: boolean) =>
        pg.exec(`INSERT INTO org_package_offers (org_id,package_id,all_personal_spaces,all_team_spaces)
          VALUES ('${org}','${pkg}',${personal},${team})`);
      await expect(insert("@offer/c", false, false)).rejects.toMatchObject({ code: "23514" });
      await insert("@offer/c", true, false);
      await insert("@offer/d", false, true);
    },
  ));

const FIXTURE = `
  INSERT INTO organizations (id,name,slug) VALUES ('${oauthOrg}','Fixtures','fixtures'), ('${otherOrg}','Other','other');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('spc_0128_default', '${oauthOrg}', 'Default', true),
    ('spc_0128_team', '${oauthOrg}', 'Team', false),
    ('spc_0128_other', '${otherOrg}', 'Other default', true);
  INSERT INTO packages (id,type) VALUES ('@ioc/gmail','integration');
`;

it("refuses to apply while an organization adopted a platform client twice, in any tiers", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, system_client_ref, client_secret_encrypted)
      VALUES
        ('${oauthOrg}', 'spc_0128_default', '@ioc/gmail', 'primary', 'google', ''),
        ('${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'google', ''),
        ('${otherOrg}', 'spc_0128_other', '@ioc/gmail', 'primary', 'google', '');
    `);
    const message = (
      await refusal(async () => pg.transaction(async (tx) => tx.exec(await migration())))
    )?.message;
    expect(message).toContain(
      "1 platform client adoption(s) beside another of the same client in their organization",
    );
    expect(message).toContain("scripts/migration/0069-prepare-space-reach.ts");
    expect(
      (await pg.query("SELECT count(*)::int AS n FROM integration_oauth_clients")).rows,
    ).toEqual([{ n: 3 }]);
  } finally {
    await pg.close();
  }
});

it("refuses to apply while a user's connection is scoped to the space whose client minted it", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    // Counted: the member's row through TEAM's own client. Not counted: an end user's row through
    // it, and a member's row in TEAM through the organization's client.
    await pg.exec(`${FIXTURE} ${USER}
      INSERT INTO end_users (id, space_id, org_id) VALUES ('eu_0128', 'spc_0128_team', '${oauthOrg}');
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted)
      VALUES
        ('01280000-0000-4000-a000-0000000000b1', '${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-app', 'x'),
        ('01280000-0000-4000-a000-0000000000b2', '${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'org-app', 'x');
      INSERT INTO integration_connections
        (integration_package_id, auth_key, account_id, org_id, space_id, user_id, end_user_id,
         credentials_encrypted, label, client_ref)
      VALUES
        ('@ioc/gmail', 'primary', 'a1', '${oauthOrg}', 'spc_0128_team', 'u-0128', NULL, 'x', 'Mine', '01280000-0000-4000-a000-0000000000b1'),
        ('@ioc/gmail', 'primary', 'a2', '${oauthOrg}', 'spc_0128_team', NULL, 'eu_0128', 'x', 'Theirs', '01280000-0000-4000-a000-0000000000b1'),
        ('@ioc/gmail', 'primary', 'a3', '${oauthOrg}', 'spc_0128_team', 'u-0128', NULL, 'x', 'Org', '01280000-0000-4000-a000-0000000000b2');
    `);
    const message = (
      await refusal(async () => pg.transaction(async (tx) => tx.exec(await migration())))
    )?.message;
    expect(message).toContain(
      "0 offer(s) in the retired mode available, 0 platform client adoption(s) beside another of the same client in their organization, 1 member connection(s) scoped to the space whose client minted them",
    );
    expect(message).toContain("scripts/migration/0069-prepare-space-reach.ts");
  } finally {
    await pg.close();
  }
});

/** The guard refuses `seed` with a message holding each of `expected`, and the rows are left as they were. */
async function expectClientRefusal(seed: string, ...expected: string[]) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}${seed}`);
    const message = (
      await refusal(async () => pg.transaction(async (tx) => tx.exec(await migration())))
    )?.message;
    for (const part of expected) expect(message).toContain(part);
    expect(
      (
        await pg.query(
          "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'integration_oauth_clients' AND column_name = 'all_team_spaces'",
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  } finally {
    await pg.close();
  }
}

it("refuses to apply while an auto-provisioned client is in a space tier, beside an org-tier one or not", async () => {
  const insert = `INSERT INTO integration_oauth_clients
    (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
     token_endpoint_auth_method, auto_provisioned, issuer)
    VALUES`;
  await expectClientRefusal(
    `${insert} ('${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'auto', '', 'none', true, 'https://as.example.com');`,
    "1 auto-provisioned and 0 default OAuth client(s) in a space tier",
    "below the upgrade floor v1.0.0-beta.74",
  );
  // The org-tier and the space-tier client of one (integration, auth, issuer) would collide on
  // the rebuilt `idx_ioc_one_auto`: the space-tier one is what the guard counts.
  await expectClientRefusal(
    `${insert}
      ('${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'org-auto', '', 'none', true, 'https://as.example.com'),
      ('${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-auto', '', 'none', true, 'https://as.example.com');`,
    "1 auto-provisioned and 0 default OAuth client(s) in a space tier",
    "below the upgrade floor v1.0.0-beta.74",
  );
});

it("refuses to apply, naming 0069, while an auto-provisioned client is flagged default", () =>
  expectClientRefusal(
    `INSERT INTO integration_oauth_clients
      (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
       token_endpoint_auth_method, auto_provisioned, issuer, is_default)
      VALUES ('${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'auto', '', 'none', true, 'https://as.example.com', true);`,
    "0 member connection(s) scoped to the space whose client minted them, 1 auto-provisioned client(s) flagged default: run scripts/migration/0069-prepare-space-reach.ts",
  ));

it("refuses to apply, naming the floor, while a space-tier client is still flagged default", () =>
  expectClientRefusal(
    `INSERT INTO integration_oauth_clients
      (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES ('${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-app', 'x', true);`,
    "0 auto-provisioned and 1 default OAuth client(s) in a space tier",
    "below the upgrade floor v1.0.0-beta.74",
  ));

it("gives every client the whole organization, keeps its former tier for 0070, and refuses a reach or an adoption the model forbids", async () => {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted, is_default)
      VALUES
        ('01280000-0000-4000-a000-0000000000a1', '${oauthOrg}', NULL, '@ioc/gmail', 'primary', 'org-app', 'x', true),
        ('01280000-0000-4000-a000-0000000000a2', '${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'team-app', 'x', false);
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, system_client_ref, client_secret_encrypted)
      VALUES ('${oauthOrg}', 'spc_0128_team', '@ioc/gmail', 'primary', 'google', '');
    `);
    await pg.exec(await migration());
    expect(
      (
        await pg.query(
          "SELECT client_id, space_id, all_personal_spaces, all_team_spaces, is_default FROM integration_oauth_clients WHERE client_id IS NOT NULL ORDER BY client_id",
        )
      ).rows,
    ).toEqual([
      {
        client_id: "org-app",
        space_id: null,
        all_personal_spaces: true,
        all_team_spaces: true,
        is_default: true,
      },
      {
        client_id: "team-app",
        space_id: "spc_0128_team",
        all_personal_spaces: true,
        all_team_spaces: true,
        is_default: false,
      },
    ]);

    const insert = (values: string) => () =>
      pg.exec(`INSERT INTO integration_oauth_clients
        (org_id, all_personal_spaces, all_team_spaces, integration_package_id, auth_key,
         client_id, client_secret_encrypted, is_default, auto_provisioned)
        VALUES ${values}`);
    // A default that does not reach every space.
    expect(
      (
        await refusal(
          insert(`('${oauthOrg}', true, false, '@ioc/gmail', 'primary', 'd', 'x', true, false)`),
        )
      )?.code,
    ).toBe("23514");
    // A machine client that does not reach every space.
    expect(
      (
        await refusal(
          insert(`('${oauthOrg}', false, false, '@ioc/gmail', 'primary', 'm', 'x', false, true)`),
        )
      )?.code,
    ).toBe("23514");
    // A second adoption of the platform client in the organization, whatever its reach.
    expect(
      (
        await refusal(() =>
          pg.exec(`INSERT INTO integration_oauth_clients
            (org_id, all_personal_spaces, all_team_spaces, integration_package_id, auth_key,
             system_client_ref, client_secret_encrypted)
            VALUES ('${oauthOrg}', false, false, '@ioc/gmail', 'primary', 'google', '')`),
        )
      )?.code,
    ).toBe("23505");
    // A chosen space must be of the client's org.
    expect(
      (
        await refusal(() =>
          pg.exec(`INSERT INTO integration_oauth_client_spaces (client_id, space_id, org_id)
            VALUES ('01280000-0000-4000-a000-0000000000a2', 'spc_0128_other', '${oauthOrg}')`),
        )
      )?.code,
    ).toBe("23503");
  } finally {
    await pg.close();
  }
});
