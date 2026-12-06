// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0070` on the schema it runs against, the journal through `0127`: a platform client
 * adopted by both an organization and its default space is merged into the organization's
 * adoption (connections re-pointed unflagged, the space's choice rewritten, the space row deleted
 * and audited), so drizzle `0128` homes the organization's in the default space without a
 * duplicate. A space-tier auto-provisioned client stops it, naming `0043`.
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
const FLOOR = "0127_offer_reach";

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
    (id, org_id, space_id, integration_package_id, auth_key, system_client_ref, client_secret_encrypted, is_default)
  VALUES
    ('${ORG_ADOPTION}', '${ORG}', NULL, '${GMAIL}', 'primary', 'google', '', true),
    ('${SPACE_ADOPTION}', '${ORG}', '${DEFAULT}', '${GMAIL}', 'primary', 'google', '', false),
    ('${TEAM_ADOPTION}', '${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'google', '', false);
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
  }, 60_000);

  it("stops on a space-tier auto-provisioned client, naming 0043", async () => {
    const dataDir = await floorDatabase(`${FIXTURE}
      INSERT INTO integration_oauth_clients
        (org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
         token_endpoint_auth_method, auto_provisioned)
      VALUES ('${ORG}', '${TEAM}', '${GMAIL}', 'primary', 'dcr', '', 'none', true);`);
    const proc = Bun.spawnSync(["bun", SCRIPT, "--apply"], {
      cwd: tempDir("cwd-0070-auto-"),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([k]) => k !== "DATABASE_URL" && k !== "PGLITE_DATA_DIR",
          ),
        ),
        PGLITE_DATA_DIR: dataDir,
      },
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stdout.toString()).toContain(
      "1 auto-provisioned client(s) at a space tier: run scripts/migration/0043-promote-auto-clients-to-org.ts --apply",
    );
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, "SELECT 1 FROM integration_oauth_clients")).toHaveLength(4);
    });
  }, 60_000);

  it("on a database past drizzle 0128 says so and writes nothing", async () => {
    const dataDir = await floorDataDir({
      through: "0128_oauth_client_reach",
      fixture: "",
      dir: tempDir("pglite-0070-past-"),
    });
    const lines = runScript(dataDir, true);
    expect(lines).toContain(
      "drizzle 0128 is applied (`integration_oauth_clients.space_id` is gone): nothing left to do.",
    );
  }, 60_000);
});
