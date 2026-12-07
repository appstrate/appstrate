// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0051` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against): a
 * dry run lists the auto-provisioned clients still flagged default and writes nothing; `--apply`
 * clears exactly those flags, a manual default and an unflagged auto client untouched; a second run
 * finds nothing.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0051-clear-auto-provisioned-defaults.ts", import.meta.url)
  .pathname;

const ORG = "e0000000-0000-4000-8000-000000000051";
const HOME = "spc_0051_home";
const LEGACY = "@mig0051/legacy";
const MANUAL = "@mig0051/manual";

const FLAGGED = "00000000-0000-4000-8000-000000000001";
const UNFLAGGED = "00000000-0000-4000-8000-000000000002";
const MANUAL_DEFAULT = "00000000-0000-4000-8000-000000000003";

const client = (
  id: string,
  integration: string,
  opts: { auto: boolean; isDefault: boolean; issuer?: string },
) => `INSERT INTO integration_oauth_clients
  (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
   token_endpoint_auth_method, is_default, auto_provisioned, issuer)
  VALUES ('${id}', '${ORG}', NULL, '${integration}', 'primary', 'cid-${id.slice(-1)}',
    ${opts.auto ? "''" : "'x'"}, ${opts.auto ? "'none'" : "NULL"}, ${opts.isDefault}, ${opts.auto},
    ${opts.issuer ? `'${opts.issuer}'` : "NULL"});`;

const FIXTURE = `
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0051', 'mig0051');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${HOME}', '${ORG}', 'Home', true);
  INSERT INTO packages (id, org_id, type, source, home_space_id) VALUES
    ('${LEGACY}', '${ORG}', 'integration', 'local', '${HOME}'),
    ('${MANUAL}', '${ORG}', 'integration', 'local', '${HOME}');
  ${client(FLAGGED, LEGACY, { auto: true, isDefault: true, issuer: "https://as.example.com" })}
  ${client(UNFLAGGED, LEGACY, { auto: true, isDefault: false, issuer: "https://other.example.com" })}
  ${client(MANUAL_DEFAULT, MANUAL, { auto: false, isDefault: true })}
`;

const tempDir = useTempDirs();
const isDefault = async (dataDir: string, id: string) =>
  (
    await inspectDataDir(dataDir, (pg) =>
      rows<{ is_default: boolean }>(
        pg,
        `SELECT is_default FROM integration_oauth_clients WHERE id = '${id}'`,
      ),
    )
  )[0]!.is_default;

describe("0051 — auto-provisioned clients' default flag cleared", () => {
  it("lists in a dry run, clears only flagged auto clients with --apply, then finds nothing", async () => {
    const dataDir = await floorDataDir({
      through: "0125_space_package_oauth_client_defaults",
      fixture: FIXTURE,
      dir: tempDir("pglite-0051-"),
    });
    const run = (apply: boolean) =>
      runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0051-") });

    let lines = run(false);
    expect(lines[0]).toBe("0051 — DRY RUN");
    expect(lines[1]).toStartWith("database: ");
    expect(lines).toContain("auto-provisioned clients flagged default: 1");
    expect(lines.some((line) => line.includes(FLAGGED))).toBe(true);
    expect(lines.at(-1)).toBe("0051: DRY RUN — nothing written. Re-run with --apply to commit.");
    expect(await isDefault(dataDir, FLAGGED)).toBe(true);

    lines = run(true);
    expect(lines).toContain("cleared: 1");
    expect(lines).toContain("left: 0");
    expect(lines.at(-1)).toBe("0051: APPLIED — committed.");
    expect(await isDefault(dataDir, FLAGGED)).toBe(false);
    expect(await isDefault(dataDir, UNFLAGGED)).toBe(false);
    expect(await isDefault(dataDir, MANUAL_DEFAULT)).toBe(true);

    lines = run(true);
    expect(lines).toContain("auto-provisioned clients flagged default: 0");
    expect(lines).toContain("cleared: 0");
  }, 60_000);
});
