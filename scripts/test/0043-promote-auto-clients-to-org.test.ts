// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0043` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against),
 * one database across the cases: a dry run writes nothing; the client of either tier minting the
 * most connections wins, a tie going to the org-tier one; the others are merged into it, and a
 * space-tier winner is promoted; a merged client's connections are re-pointed and flagged for
 * reconnection; user-owned rows are widened, end users' rows stay in their space; a second
 * `--apply` finds nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0043-promote-auto-clients-to-org.ts", import.meta.url)
  .pathname;

const ORG = "e0000000-0000-4000-8000-000000000043";
const USER = "usr_0043_owner";
const S1 = "spc_0043_s1";
const S2 = "spc_0043_s2";
const END_USER = "eu_0043";
const DCR = "@mig0043/dcr";
const WITH_ORG = "@mig0043/with-org";
const BEATS_ORG = "@mig0043/beats-org";
const ISSUER = "https://mcp.example.com";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Client ids by case (see `uuid`).
// DCR: two space-tier clients, no org one; `WINNER` holds the most connections, `LOSER` is older.
const LOSER = 1;
const WINNER = 2;
const WINNER_ROWS = [11, 12, 13];
const LOSER_ROW = 14;
const END_USER_ROW = 15;
// WITH_ORG: an org-tier client and two space-tier ones, one connection each: the tie goes to the org.
const ORG_CLIENT = 3;
const ORG_CLIENT_ROW = 16;
const MERGED = [4, 5];
const MERGED_ROWS = [17, 18];
// BEATS_ORG: an org-tier client with one connection, a space-tier one with two.
const BEATEN_ORG_CLIENT = 6;
const BEATEN_ORG_ROW = 19;
const SPACE_WINNER = 7;
const SPACE_WINNER_ROWS = [20, 21];

let seq = 0;
/** An auto-provisioned client; creation order is the order of the calls. */
const autoClient = (n: number, integration: string, space: string | null) => `
  INSERT INTO integration_oauth_clients
    (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
     token_endpoint_auth_method, auto_provisioned, issuer, created_at)
  VALUES ('${uuid(n)}', '${ORG}', ${space ? `'${space}'` : "NULL"}, '${integration}', 'primary',
    'cid-${n}', '', 'none', true, ${integration === DCR ? `'${ISSUER}'` : "NULL"},
    '2026-01-01T00:00:00Z'::timestamptz + interval '${seq++} seconds');`;

const connection = (
  n: number,
  integration: string,
  space: string | null,
  client: number,
  endUser = false,
) => `
  INSERT INTO integration_connections
    (id, integration_package_id, auth_key, account_id, org_id, space_id, user_id, end_user_id,
     credentials_encrypted, client_ref, label)
  VALUES ('${uuid(n)}', '${integration}', 'primary', 'acct-${n}', '${ORG}',
    ${space ? `'${space}'` : "NULL"}, ${endUser ? "NULL" : `'${USER}'`},
    ${endUser ? `'${END_USER}'` : "NULL"}, 'x', '${uuid(client)}', 'Connexion ${n}');`;

const FIXTURE = `
  INSERT INTO "user" (id, name, email) VALUES ('${USER}', 'Owner', 'o-0043@test.com');
  INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Mig 0043', 'mig0043');
  INSERT INTO org_members (org_id, user_id, role) VALUES ('${ORG}', '${USER}', 'owner');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${S1}', '${ORG}', 'S1', true), ('${S2}', '${ORG}', 'S2', false);
  INSERT INTO end_users (id, org_id, space_id) VALUES ('${END_USER}', '${ORG}', '${S2}');
  INSERT INTO packages (id, org_id, type, source, home_space_id) VALUES
    ('${DCR}', '${ORG}', 'integration', 'local', '${S1}'),
    ('${WITH_ORG}', '${ORG}', 'integration', 'local', '${S1}'),
    ('${BEATS_ORG}', '${ORG}', 'integration', 'local', '${S1}');
  ${autoClient(LOSER, DCR, S2)}
  ${autoClient(WINNER, DCR, S1)}
  ${WINNER_ROWS.map((n) => connection(n, DCR, S1, WINNER)).join("\n")}
  ${connection(LOSER_ROW, DCR, S2, LOSER)}
  ${connection(END_USER_ROW, DCR, S2, LOSER, true)}
  ${autoClient(ORG_CLIENT, WITH_ORG, null)}
  ${connection(ORG_CLIENT_ROW, WITH_ORG, null, ORG_CLIENT)}
  ${autoClient(MERGED[0]!, WITH_ORG, S1)} ${autoClient(MERGED[1]!, WITH_ORG, S2)}
  ${connection(MERGED_ROWS[0]!, WITH_ORG, S1, MERGED[0]!)}
  ${connection(MERGED_ROWS[1]!, WITH_ORG, S2, MERGED[1]!)}
  ${autoClient(BEATEN_ORG_CLIENT, BEATS_ORG, null)}
  ${connection(BEATEN_ORG_ROW, BEATS_ORG, null, BEATEN_ORG_CLIENT)}
  ${autoClient(SPACE_WINNER, BEATS_ORG, S1)}
  ${SPACE_WINNER_ROWS.map((n) => connection(n, BEATS_ORG, S1, SPACE_WINNER)).join("\n")}
`;

const tempDir = useTempDirs();
// One database across the cases: `useTempDirs` removes its directories after each test.
const sharedDir = mkdtempSync(join(tmpdir(), "pglite-0043-"));
let dataDir: string;
const run = (apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0043-") });
const query = (sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));

const idsIn = (ns: number[]) => ns.map((n) => `'${uuid(n)}'`).join(", ");
const clientsOf = (integration: string) =>
  query(
    `SELECT * FROM integration_oauth_clients WHERE integration_package_id = '${integration}' ORDER BY id`,
  );
const connectionsOf = async (ns: number[]) =>
  new Map(
    (await query(`SELECT * FROM integration_connections WHERE id IN (${idsIn(ns)})`)).map((row) => [
      row.id as string,
      row,
    ]),
  );
const scopeWidenedAudits = () =>
  query(`SELECT * FROM audit_events WHERE action = 'integration.connection.scope_widened'`);

describe("0043 — space-tier auto clients moved to the org tier", () => {
  beforeAll(async () => {
    dataDir = await floorDataDir({
      through: "0125_space_package_oauth_client_defaults",
      fixture: FIXTURE,
      dir: sharedDir,
    });
  }, 60_000);

  afterAll(() => rmSync(sharedDir, { recursive: true, force: true }));

  const ALL_ROWS = [
    ...WINNER_ROWS,
    LOSER_ROW,
    END_USER_ROW,
    ORG_CLIENT_ROW,
    ...MERGED_ROWS,
    BEATEN_ORG_ROW,
    ...SPACE_WINNER_ROWS,
  ];

  it("(c) a dry run leaves the clients and connections as they are", async () => {
    const before = [await clientsOf(DCR), await clientsOf(WITH_ORG), await clientsOf(BEATS_ORG)];
    const rowsBefore = await connectionsOf(ALL_ROWS);

    const lines = run(false);
    expect(lines[0]).toBe("0043 — DRY RUN");
    expect(lines[1]).toStartWith("database: ");
    expect(lines).toContain("to promote: 5");
    expect(lines).toContain(`org ${ORG}: promoted 2, merged 4, re-pointed 5, widened 8`);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect([await clientsOf(DCR), await clientsOf(WITH_ORG), await clientsOf(BEATS_ORG)]).toEqual(
      before,
    );
    expect(await connectionsOf(ALL_ROWS)).toEqual(rowsBefore);
    expect(await scopeWidenedAudits()).toEqual([]);
  }, 60_000);

  it("(a) promotes the space client with the most connections and merges the other into it", async () => {
    const lines = run(true);
    expect(lines.at(-1)).toBe("0043: APPLIED — committed.");
    expect(lines).toContain("space-tier auto clients left: 0");

    const clients = await clientsOf(DCR);
    expect(clients.map((c) => c.id)).toEqual([uuid(WINNER)]);
    expect(clients[0]!.space_id).toBeNull();
    expect(clients[0]!.is_default).toBe(false);

    const rowsOf = await connectionsOf([...WINNER_ROWS, LOSER_ROW, END_USER_ROW]);
    for (const n of [LOSER_ROW, END_USER_ROW]) {
      expect(rowsOf.get(uuid(n))!.client_ref).toBe(uuid(WINNER));
      expect(rowsOf.get(uuid(n))!.needs_reconnection).toBe(true);
    }
    for (const n of WINNER_ROWS) {
      expect(rowsOf.get(uuid(n))!.client_ref).toBe(uuid(WINNER));
      expect(rowsOf.get(uuid(n))!.needs_reconnection).toBe(false);
    }
    for (const n of [...WINNER_ROWS, LOSER_ROW]) {
      expect(rowsOf.get(uuid(n))!.space_id).toBeNull();
    }
    expect(rowsOf.get(uuid(LOSER_ROW))!.origin_space_id).toBe(S2);
    expect(rowsOf.get(uuid(END_USER_ROW))!.space_id).toBe(S2);
  }, 60_000);

  it("(b) merges every space client into an org-tier client that ties them", async () => {
    expect((await clientsOf(WITH_ORG)).map((c) => c.id)).toEqual([uuid(ORG_CLIENT)]);
    const rowsOf = await connectionsOf([ORG_CLIENT_ROW, ...MERGED_ROWS]);
    for (const n of MERGED_ROWS) {
      expect(rowsOf.get(uuid(n))!.client_ref).toBe(uuid(ORG_CLIENT));
      expect(rowsOf.get(uuid(n))!.needs_reconnection).toBe(true);
      expect(rowsOf.get(uuid(n))!.space_id).toBeNull();
    }
    expect(rowsOf.get(uuid(ORG_CLIENT_ROW))!.needs_reconnection).toBe(false);
  });

  it("(e) a space client minting more connections beats the org-tier one, which is merged into it", async () => {
    const clients = await clientsOf(BEATS_ORG);
    expect(clients.map((c) => c.id)).toEqual([uuid(SPACE_WINNER)]);
    expect(clients[0]!.space_id).toBeNull();
    const rowsOf = await connectionsOf([BEATEN_ORG_ROW, ...SPACE_WINNER_ROWS]);
    expect(rowsOf.get(uuid(BEATEN_ORG_ROW))!.client_ref).toBe(uuid(SPACE_WINNER));
    expect(rowsOf.get(uuid(BEATEN_ORG_ROW))!.needs_reconnection).toBe(true);
    for (const n of SPACE_WINNER_ROWS) {
      expect(rowsOf.get(uuid(n))!.client_ref).toBe(uuid(SPACE_WINNER));
      expect(rowsOf.get(uuid(n))!.needs_reconnection).toBe(false);
      expect(rowsOf.get(uuid(n))!.space_id).toBeNull();
      expect(rowsOf.get(uuid(n))!.origin_space_id).toBe(S1);
    }
  });

  it("(f) records one system scope_widened per widened connection, in the space it left", async () => {
    const audits = await scopeWidenedAudits();
    const widened = await connectionsOf([
      ...WINNER_ROWS,
      LOSER_ROW,
      ...MERGED_ROWS,
      ...SPACE_WINNER_ROWS,
    ]);
    expect(audits.map((a) => a.resource_id).sort()).toEqual([...widened.keys()].sort());
    for (const audit of audits) {
      const row = widened.get(audit.resource_id as string)!;
      expect(audit).toMatchObject({
        org_id: ORG,
        space_id: row.origin_space_id,
        actor_type: "system",
        actor_id: null,
        resource_type: "integration_connection",
        after: { originSpaceId: row.origin_space_id, label: row.label },
      });
      expect(audit.before).toMatchObject({ spaceId: row.origin_space_id });
    }
    expect(audits.find((a) => a.resource_id === uuid(END_USER_ROW))).toBeUndefined();
  });

  it("(d) a second --apply finds nothing to promote", () => {
    const lines = run(true);
    expect(lines).toContain("to promote: 0");
    expect(lines).toContain("space-tier auto clients left: 0");
    expect(lines.at(-1)).toBe("0043: APPLIED — committed.");
  }, 60_000);
});
