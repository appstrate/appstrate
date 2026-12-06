// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0071` after drizzle `0128`: a member's connection scoped to the home of a client reaching
 * nothing beyond it (what `0128` made of a space client) is widened to org scope, its label
 * deduplicated and its space kept as `origin_space_id`; an end user's row, a row minted by a
 * client reaching more, and a row of another space are left as they are.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir as inspect,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0071-widen-space-client-connections.ts", import.meta.url)
  .pathname;
const FLOOR = "0128_oauth_client_reach";

const ORG = "e0000000-0000-4000-8000-000000000071";
const USER = "usr_0071_owner";
const DEFAULT = "spc_0071_default";
const TEAM = "spc_0071_team";
const OTHER = "spc_0071_other";
const END_USER = "eu_0071";
const GMAIL = "@mig0071/gmail";
/** Homed in TEAM, reaching nothing more: the former space client. */
const NARROW = "e0000000-0000-4000-8000-0000000000a1";
/** Homed in TEAM, reaching one more space: never a former space client. */
const CHOSEN = "e0000000-0000-4000-8000-0000000000a2";
const WIDEN = "e0000000-0000-4000-8000-0000000000c1";
const END_USER_ROW = "e0000000-0000-4000-8000-0000000000c2";
const CHOSEN_ROW = "e0000000-0000-4000-8000-0000000000c3";
const ORG_ROW = "e0000000-0000-4000-8000-0000000000c4";

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'owner-0071@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0071', 'mig0071');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${DEFAULT}', '${ORG}', 'Default', true), ('${TEAM}', '${ORG}', 'Team', false),
    ('${OTHER}', '${ORG}', 'Other', false);
  INSERT INTO end_users (id, org_id, space_id, external_id) VALUES ('${END_USER}', '${ORG}', '${TEAM}', 'x');
  INSERT INTO packages (id, type) VALUES ('${GMAIL}', 'integration');
  INSERT INTO integration_oauth_clients
    (id, org_id, home_space_id, personal_spaces, all_team_spaces, integration_package_id, auth_key,
     client_id, client_secret_encrypted)
  VALUES
    ('${NARROW}', '${ORG}', '${TEAM}', 'none', false, '${GMAIL}', 'primary', 'narrow', 'x'),
    ('${CHOSEN}', '${ORG}', '${TEAM}', 'none', false, '${GMAIL}', 'primary', 'chosen', 'x');
  INSERT INTO integration_oauth_client_spaces (client_id, space_id, org_id)
    VALUES ('${CHOSEN}', '${OTHER}', '${ORG}');
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id, end_user_id,
     credentials_encrypted, label, client_ref)
  VALUES
    ('${WIDEN}', '${GMAIL}', 'primary', 'a', '${ORG}', '${TEAM}', '${USER}', NULL, 'x', 'Gmail', '${NARROW}'),
    ('${END_USER_ROW}', '${GMAIL}', 'primary', 'b', '${ORG}', '${TEAM}', NULL, '${END_USER}', 'x', 'Gmail', '${NARROW}'),
    ('${CHOSEN_ROW}', '${GMAIL}', 'primary', 'c', '${ORG}', '${TEAM}', '${USER}', NULL, 'x', 'Chosen', '${CHOSEN}'),
    ('${ORG_ROW}', '${GMAIL}', 'primary', 'd', '${ORG}', NULL, '${USER}', NULL, 'x', 'Gmail', NULL);
`;

const tempDir = useTempDirs();
const floorDatabase = () =>
  floorDataDir({ through: FLOOR, fixture: FIXTURE, dir: tempDir("pglite-0071-") });
const runScript = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0071-") });

const CONNECTIONS =
  "SELECT id, space_id, origin_space_id, label FROM integration_connections ORDER BY id";

describe("0071 — widen the connections of former space clients", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, false);
    expect(lines).toContain("to widen: 1");
    expect(lines.at(-1)).toContain("DRY RUN — rolled back");
    await inspect(dataDir, async (pg) => {
      expect(
        await rows(pg, `SELECT 1 FROM integration_connections WHERE space_id IS NULL`),
      ).toHaveLength(1);
    });
  }, 60_000);

  it("--apply widens the member's row of the narrow client only, and a second run finds nothing", async () => {
    const dataDir = await floorDatabase();
    const lines = runScript(dataDir, true);
    expect(lines).toContain(`org ${ORG}: widened 1, relabeled 1`);
    expect(lines).toContain(`  relabel ${WIDEN}: "Gmail" → "Gmail (2)"`);
    expect(lines.at(-1)).toBe("0071: APPLIED — committed.");
    await inspect(dataDir, async (pg) => {
      expect(await rows(pg, CONNECTIONS)).toEqual([
        { id: WIDEN, space_id: null, origin_space_id: TEAM, label: "Gmail (2)" },
        { id: END_USER_ROW, space_id: TEAM, origin_space_id: null, label: "Gmail" },
        { id: CHOSEN_ROW, space_id: TEAM, origin_space_id: null, label: "Chosen" },
        { id: ORG_ROW, space_id: null, origin_space_id: null, label: "Gmail" },
      ]);
      expect(await rows(pg, "SELECT space_id, action, resource_id FROM audit_events")).toEqual([
        { space_id: TEAM, action: "integration.connection.scope_widened", resource_id: WIDEN },
      ]);
    });
    expect(runScript(dataDir, true)).toContain("to widen: 0");
  }, 60_000);
});
