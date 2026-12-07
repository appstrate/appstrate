// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0070` on a database at drizzle `0125` (beta.74's last entry, where it runs in
 * production): a platform client adopted by both an organization and its default space is merged
 * into the organization's adoption (connections re-pointed unflagged, the space's choice rewritten,
 * the space row deleted and audited), so drizzle `0126`, `0127` and `0128` then apply and `0128`
 * homes the organization's in the default space without a duplicate.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir as inspect,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0070-prepare-oauth-client-homes.ts", import.meta.url).pathname;
const FLOOR = "0125_space_package_oauth_client_defaults";

const ORG = "e0000000-0000-4000-8000-000000000070";
const USER = "usr_0070_owner";
const DEFAULT = "spc_0070_default";
const TEAM = "spc_0070_team";
const GMAIL = "@mig0070/gmail";
const ORG_ADOPTION = "e0000000-0000-4000-8000-0000000000a1";
const SPACE_ADOPTION = "e0000000-0000-4000-8000-0000000000a2";
/** The team space's adoption of the same platform client: not a duplicate once homed. */
const TEAM_ADOPTION = "e0000000-0000-4000-8000-0000000000a3";
const CONNECTION = "e0000000-0000-4000-8000-0000000000c1";

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'owner-0070@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0070', 'mig0070');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${DEFAULT}', '${ORG}', 'Default', true), ('${TEAM}', '${ORG}', 'Team', false);
  INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
  INSERT INTO integration_oauth_clients
    (id, org_id, space_id, integration_package_id, auth_key, system_client_ref, client_id, client_secret_encrypted, is_default)
  VALUES
    ('${ORG_ADOPTION}', '${ORG}', NULL, '${GMAIL}', 'primary', 'google', '', '', true),
    ('${SPACE_ADOPTION}', '${ORG}', '${DEFAULT}', '${GMAIL}', 'primary', 'google', '', '', false),
    ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'google', '', '', false);
  INSERT INTO space_packages (space_id, package_id, enabled, oauth_client_defaults) VALUES
    ('${DEFAULT}', '${GMAIL}', true, '{"primary": "${SPACE_ADOPTION}"}'),
    ('${TEAM}', '${GMAIL}', true, '{"primary": "${TEAM_ADOPTION}"}');
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id,
     credentials_encrypted, label, client_ref)
  VALUES ('${CONNECTION}', '${GMAIL}', 'primary', 'acct', '${ORG}', '${DEFAULT}', '${USER}',
    'x', 'Gmail', '${SPACE_ADOPTION}');
`;

const tempDir = useTempDirs();
const floorDatabase = (fixture = FIXTURE) =>
  floorDataDir({ through: FLOOR, fixture, dir: tempDir("pglite-0070-") });
const runScript = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0070-") });

/** The release's migrations `0126` to `0128`, applied after the script as the boot applies them. */
async function applyReleaseMigrations(dataDir: string): Promise<void> {
  await inspect(dataDir, async (pg) => {
    for (const file of [
      "0126_integration_clients_and_model_connections",
      "0127_space_package_run_size",
      "0128_space_reach",
    ] as const) {
      const migration = await Bun.file(
        new URL(`../../packages/db/drizzle/${file}.sql`, import.meta.url),
      ).text();
      await pg.transaction((tx) => tx.exec(migration.replaceAll("--> statement-breakpoint", "")));
    }
  });
}

const SUMMARY = "adoptions merged: 1, connections re-pointed: 1, space choices rewritten: 1";

describe("0070 — prepare the OAuth client homes", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, false);
    expect(lines[0]).toBe("0070 — DRY RUN");
    expect(lines).toContain(SUMMARY);
    expect(lines.at(-1)).toContain("DRY RUN — rolled back");
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT 1 FROM integration_oauth_clients")).toHaveLength(3);
      expect(await rows(pg, "SELECT client_ref FROM integration_connections")).toEqual([
        { client_ref: SPACE_ADOPTION },
      ]);
    });
  }, 60_000);

  it("--apply merges the default space's adoption into the organization's, and a second --apply writes nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, true);
    expect(lines).toContain(SUMMARY);
    expect(lines.at(-1)).toBe("0070: APPLIED — committed.");
    await inspect(dataDir, async (pg) => {
      expect(
        await rows(pg, "SELECT id, space_id FROM integration_oauth_clients ORDER BY id"),
      ).toEqual([
        { id: ORG_ADOPTION, space_id: null },
        { id: TEAM_ADOPTION, space_id: TEAM },
      ]);
      expect(
        await rows(pg, "SELECT client_ref, needs_reconnection FROM integration_connections"),
      ).toEqual([{ client_ref: ORG_ADOPTION, needs_reconnection: false }]);
      expect(
        await rows(
          pg,
          "SELECT space_id, oauth_client_defaults FROM space_packages ORDER BY space_id",
        ),
      ).toEqual([
        { space_id: DEFAULT, oauth_client_defaults: { primary: ORG_ADOPTION } },
        { space_id: TEAM, oauth_client_defaults: { primary: TEAM_ADOPTION } },
      ]);
      expect(
        await rows(
          pg,
          "SELECT space_id, actor_type, action, resource_type, resource_id, after FROM audit_events",
        ),
      ).toEqual([
        {
          space_id: DEFAULT,
          actor_type: "system",
          action: "integration.oauth_client.deleted",
          resource_type: "integration",
          resource_id: `${GMAIL}#primary#${SPACE_ADOPTION}`,
          after: {
            reason: "merged_into_org_adoption",
            mergedInto: ORG_ADOPTION,
            repointedConnections: 1,
          },
        },
      ]);
    });
    expect(runScript(dataDir, true)).toContain(
      "adoptions merged: 0, connections re-pointed: 0, space choices rewritten: 0",
    );

    // The release's migrations then apply from `0125`: `0128`'s guard no longer refuses, and the
    // organization's adoption is homed in the default space.
    await applyReleaseMigrations(dataDir);
    await inspect(dataDir, async (pg) => {
      expect(
        await rows(pg, "SELECT id, home_space_id FROM integration_oauth_clients ORDER BY id"),
      ).toEqual([
        { id: ORG_ADOPTION, home_space_id: DEFAULT },
        { id: TEAM_ADOPTION, home_space_id: TEAM },
      ]);
    });
  }, 60_000);

  it("on a database past drizzle 0128 says so and writes nothing", async () => {
    const dataDir = await floorDataDir({
      through: "0128_space_reach",
      fixture: "",
      dir: tempDir("pglite-0070-past-"),
    });
    const lines = runScript(dataDir, true);
    expect(lines).toContain(
      "drizzle 0128 is applied (`integration_oauth_clients.space_id` is gone): nothing left to do.",
    );
    expect(lines.at(-1)).toBe("0070: nothing to do.");
    expect(lines.join("\n")).not.toContain("APPLIED");
  }, 60_000);
});
