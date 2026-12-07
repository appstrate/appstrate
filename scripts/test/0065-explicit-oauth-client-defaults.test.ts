// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0065` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against):
 * implicit OAuth client defaults become explicit.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0065-explicit-oauth-client-defaults.ts", import.meta.url)
  .pathname;

const ORG = "e0000000-0000-4000-8000-000000000065";
const USER = "usr_0065_owner";
const A = "spc_0065_a"; // the default space: the integration's home, placed there without a row
const B = "spc_0065_b"; // the integration has a row there
const C = "spc_0065_c"; // the integration is placed nowhere there
const PERSONAL = "spc_0065_personal";
const INTEGRATION = "@mig0065/service";
const SYSTEM = "@mig0065/system";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface ClientSpec {
  n: number;
  space: string | null;
  auth: string;
  isDefault?: boolean;
  auto?: boolean;
  integration?: string;
}

/** One client row; creation order (`n`) is the old fallback's order. */
const client = (c: ClientSpec) => `INSERT INTO integration_oauth_clients
  (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
   token_endpoint_auth_method, auto_provisioned, issuer, is_default, created_at)
  VALUES ('${uuid(c.n)}', '${ORG}', ${c.space ? `'${c.space}'` : "NULL"}, '${c.integration ?? INTEGRATION}',
    '${c.auth}', 'c-${c.n}', ${c.auto ? "''" : "'x'"}, ${c.auto ? "'none'" : "NULL"}, ${c.auto === true},
    ${c.auto ? "'https://as.example.com'" : "NULL"}, ${c.isDefault === true},
    '2026-01-01T00:00:00Z'::timestamptz + interval '${c.n} seconds');`;

const BASE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0065@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0065', 'mig0065');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${A}', '${ORG}', 'A', true), ('${B}', '${ORG}', 'B', false), ('${C}', '${ORG}', 'C', false);
  INSERT INTO spaces (id, org_id, name, owner_user_id, visibility) VALUES
    ('${PERSONAL}', '${ORG}', 'Mine', '${USER}', 'private');
  INSERT INTO packages (id, org_id, type, source, home_space_id) VALUES
    ('${INTEGRATION}', '${ORG}', 'integration', 'local', '${A}');
  INSERT INTO packages (id, type, source) VALUES ('${SYSTEM}', 'integration', 'system');
  INSERT INTO space_packages (space_id, package_id, enabled) VALUES ('${B}', '${INTEGRATION}', true);
`;

// The ids by case (see `uuid`).
const FLAGGED_OLD = 1;
const FLAGGED = 2;
const FALLBACK_OLDEST = 4;
const ORG_FLAGGED = 8;
const ORG_OLDEST = 10;
const OTHER_SPACE = 12;
const UNPLACED = 13;

/** The shapes of a beta.74 database: every step (a to d), the skips, and a space placed nowhere. */
const CASES = [
  // a: a flagged space row (not the oldest) beside an org flag → choice = the flagged row.
  client({ n: FLAGGED_OLD, space: A, auth: "flagged" }),
  client({ n: FLAGGED, space: A, auth: "flagged", isDefault: true }),
  client({ n: 3, space: null, auth: "flagged", isDefault: true }),
  // b: no flag anywhere → the oldest own manual client (never the auto one).
  client({ n: FALLBACK_OLDEST, space: A, auth: "fallback" }),
  client({ n: 5, space: A, auth: "fallback" }),
  client({ n: 6, space: A, auth: "fallback", auto: true }),
  // b skipped: the org flags a client for the auth, the space inherits.
  client({ n: 7, space: A, auth: "orgflag" }),
  client({ n: ORG_FLAGGED, space: null, auth: "orgflag", isDefault: true }),
  // c: an org tier with manual clients and none flagged → its oldest manual one.
  client({ n: 9, space: null, auth: "orgfallback", auto: true }),
  client({ n: ORG_OLDEST, space: null, auth: "orgfallback" }),
  client({ n: 11, space: null, auth: "orgfallback" }),
  // Another space with its own manual client and an org tier with none.
  client({ n: OTHER_SPACE, space: B, auth: "solo" }),
  // A space the integration is not placed in: its choice cannot be written.
  client({ n: UNPLACED, space: C, auth: "solo", isDefault: true }),
].join("\n");

const tempDir = useTempDirs();
const database = (fixture: string, prepare?: Parameters<typeof floorDataDir>[0]["prepare"]) =>
  floorDataDir({
    through: "0125_space_package_oauth_client_defaults",
    fixture: BASE + fixture,
    dir: tempDir("pglite-0065-"),
    prepare,
  });
const run = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0065-") });
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));

/** The space choices, `<space>|<auth>` → client id. */
const choices = async (dataDir: string) =>
  Object.fromEntries(
    (
      await query(
        dataDir,
        `SELECT space_id || '|' || e.k AS key, e.v AS client_id FROM space_packages,
           jsonb_each_text(oauth_client_defaults) AS e(k, v) ORDER BY 1`,
      )
    ).map((r) => [r.key, r.client_id]),
  );
const placementOf = async (dataDir: string, space: string, pkg = INTEGRATION) =>
  (
    await query(
      dataDir,
      `SELECT enabled, placed_by_offer, oauth_client_defaults FROM space_packages
       WHERE space_id = '${space}' AND package_id = '${pkg}'`,
    )
  )[0];
const isDefault = async (dataDir: string, n: number) =>
  (
    await query(dataDir, `SELECT is_default FROM integration_oauth_clients WHERE id = '${uuid(n)}'`)
  )[0]!.is_default;
const offer = (mode: string) =>
  `INSERT INTO org_package_offers (org_id, package_id, mode) VALUES ('${ORG}', '${INTEGRATION}', '${mode}');`;

describe("0065 — OAuth client defaults become explicit", () => {
  it("a dry run writes nothing", async () => {
    const dataDir = await database(CASES);
    const lines = run(dataDir, false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await choices(dataDir)).toEqual({});
    expect(await isDefault(dataDir, FLAGGED)).toBe(true);
    expect(await placementOf(dataDir, A)).toBeUndefined();
  }, 60_000);

  it("--apply preserves the effective defaults the old rules gave; a second --apply writes nothing", async () => {
    const dataDir = await database(CASES);
    const lines = run(dataDir, true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    expect(lines).toContain("placement rows created to hold a choice: 1");
    expect(lines).toContain("space choices not written (integration not placed): 1");
    expect(await choices(dataDir)).toEqual({
      // a: the flagged row, not the oldest.
      [`${A}|flagged`]: uuid(FLAGGED),
      // b: the oldest manual client, never the auto-provisioned one; none where the org flags one.
      [`${A}|fallback`]: uuid(FALLBACK_OLDEST),
      // b also reaches a space whose org has no client.
      [`${B}|solo`]: uuid(OTHER_SPACE),
    });
    // c: the oldest manual org client is flagged; a flagged one stays.
    expect(await isDefault(dataDir, ORG_OLDEST)).toBe(true);
    expect(await isDefault(dataDir, ORG_FLAGGED)).toBe(true);
    // A placed without a row: the row is created off, never activated; B's row keeps its state.
    expect(await placementOf(dataDir, A)).toMatchObject({ enabled: false, placed_by_offer: false });
    expect((await placementOf(dataDir, B))!.enabled).toBe(true);
    // C: no placement, no choice, reported.
    expect(await placementOf(dataDir, C)).toBeUndefined();
    expect(lines).toContain(
      `  ${C}: ${INTEGRATION} solo → flagged client ${uuid(UNPLACED)} NOT written: the integration is not placed in this space`,
    );
    // d: no space row is flagged any more.
    expect(
      await query(
        dataDir,
        "SELECT id FROM integration_oauth_clients WHERE space_id IS NOT NULL AND is_default",
      ),
    ).toEqual([]);

    const again = run(dataDir, true);
    expect(again.at(-1)).toContain("nothing pending");
    expect(await choices(dataDir)).toEqual({
      [`${A}|flagged`]: uuid(FLAGGED),
      [`${A}|fallback`]: uuid(FALLBACK_OLDEST),
      [`${B}|solo`]: uuid(OTHER_SPACE),
    });
  }, 60_000);

  it("a re-run after the release writes nothing: a space that chose to inherit stays so", async () => {
    // After the release some space has chosen (the first space client writes one).
    const dataDir = await database(
      [client({ n: 1, space: B, auth: "solo" }), client({ n: 2, space: A, auth: "bonly" })].join(
        "\n",
      ),
      async (pg) => {
        await pg.exec(
          `UPDATE space_packages SET oauth_client_defaults = '{"solo": "${uuid(1)}"}'
           WHERE space_id = '${B}'`,
        );
      },
    );
    const lines = run(dataDir, true);
    expect(lines.at(-1)).toContain("nothing pending");
    expect(await choices(dataDir)).toEqual({ [`${B}|solo`]: uuid(1) });
  }, 60_000);

  it("a database whose only implicit defaults are step b's is still made explicit", async () => {
    // Every org tier flagged, no flagged space row, no choice anywhere: the guard would read 0.
    const dataDir = await database(
      [
        client({ n: 1, space: null, auth: "flagged", isDefault: true }),
        client({ n: 2, space: B, auth: "solo" }),
        client({ n: 3, space: B, auth: "solo" }),
      ].join("\n"),
    );
    const lines = run(dataDir, true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    expect(await choices(dataDir)).toEqual({ [`${B}|solo`]: uuid(2) });
  }, 60_000);

  it("does not override a space that already has a choice while other rows are pending", async () => {
    const dataDir = await database(
      [
        client({ n: 1, space: A, auth: "chosen" }),
        client({ n: 2, space: A, auth: "chosen" }),
        client({ n: 3, space: A, auth: "other", isDefault: true }),
      ].join("\n"),
      async (pg) => {
        await pg.exec(
          `INSERT INTO space_packages (space_id, package_id, enabled, oauth_client_defaults)
           VALUES ('${A}', '${INTEGRATION}', false, '{"chosen": "${uuid(2)}"}')`,
        );
      },
    );
    run(dataDir, true);
    expect(await choices(dataDir)).toEqual({
      [`${A}|chosen`]: uuid(2),
      [`${A}|other`]: uuid(3),
    });
  }, 60_000);

  it("an offer places it without a row: the created row follows the offer's mode", async () => {
    const dataDir = await database(
      offer("on_by_default") + client({ n: 1, space: C, auth: "solo", isDefault: true }),
    );
    run(dataDir, true);
    expect(await placementOf(dataDir, C)).toMatchObject({ enabled: true, placed_by_offer: true });
    expect((await choices(dataDir))[`${C}|solo`]).toBe(uuid(1));
  }, 60_000);

  it("an `available` offer places it without a row: the created row is off and offer-only; two auths land on one row", async () => {
    const dataDir = await database(
      offer("available") +
        client({ n: 1, space: C, auth: "solo", isDefault: true }) +
        client({ n: 2, space: C, auth: "second", isDefault: true }),
    );
    const lines = run(dataDir, true);
    expect(await placementOf(dataDir, C)).toMatchObject({
      enabled: false,
      placed_by_offer: true,
      oauth_client_defaults: { solo: uuid(1), second: uuid(2) },
    });
    expect(lines).toContain("placement rows created to hold a choice: 1");
  }, 60_000);

  it("a personal space takes a choice only where an offer places the integration", async () => {
    const dry = await database(client({ n: 1, space: PERSONAL, auth: "solo", isDefault: true }));
    expect(run(dry, false)).toContain(
      `  ${PERSONAL}: ${INTEGRATION} solo → flagged client ${uuid(1)} NOT written: the integration is not placed in this space`,
    );
    const dataDir = await database(
      offer("available") + client({ n: 1, space: PERSONAL, auth: "solo", isDefault: true }),
    );
    run(dataDir, true);
    expect(await placementOf(dataDir, PERSONAL)).toMatchObject({
      enabled: false,
      placed_by_offer: true,
      oauth_client_defaults: { solo: uuid(1) },
    });
  }, 60_000);

  it("a system integration is placed without a row: the row is created off, not offered", async () => {
    const dataDir = await database(
      client({ n: 1, space: C, auth: "solo", isDefault: true, integration: SYSTEM }),
    );
    run(dataDir, true);
    expect(await placementOf(dataDir, C, SYSTEM)).toMatchObject({
      enabled: false,
      placed_by_offer: false,
      oauth_client_defaults: { solo: uuid(1) },
    });
  }, 60_000);
});
