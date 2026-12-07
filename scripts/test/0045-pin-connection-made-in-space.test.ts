// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0045` on a database at drizzle `0125` (beta.74's last entry, the schema it ran against).
 * The main fixture: a member owning a connection made in a space and another made elsewhere, both
 * usable there, whose last run of an agent there bound the first by default after the second
 * existed. It gets a member pin; a dry run writes nothing, a second `--apply` neither. Every other
 * case is that fixture with one condition changed. Enabled schedules naming no set where their
 * member owns several usable connections are listed with what their next fire binds through.
 */

import { describe, expect, it } from "bun:test";
import {
  floorDataDir,
  inspectDataDir,
  rows,
  runMigrationScript,
  runMigrationScriptRefused,
  useTempDirs,
} from "./helpers/floor-database.ts";

const SCRIPT = new URL("../migration/0045-pin-connection-made-in-space.ts", import.meta.url)
  .pathname;

const ORG = "e0000000-0000-4000-8000-000000000045";
const OTHER_ORG = "e0000000-0000-4000-8000-000000000145";
const OWNER = "usr_0045_owner";
const COLLEAGUE = "usr_0045_colleague";
const OTHER_OWNER = "usr_0045_other";
/** The space under test, another one of the same organization, and a third. */
const HERE = "spc_0045_here";
const ELSEWHERE = "spc_0045_elsewhere";
const THIRD = "spc_0045_third";
const OTHER_HOME = "spc_0045_other_home";
const OTHER_SECOND = "spc_0045_other_second";
const INTEGRATION = "@mig0045/svc";
const AGENT = "@mig0045/agent";
const UNDECLARING = "@mig0045/undeclaring";
const PUBLISHED = "@mig0045/published";
const SHADOW = "@mig0045/shadow";
const THEIR_AGENT = "@mig0045-other/agent";

const agentManifest = {
  name: AGENT,
  version: "1.0.0",
  type: "agent",
  schema_version: "0.2",
  display_name: "Pinned agent",
  dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
  integrations_configuration: { [INTEGRATION]: { tools: ["search"] } },
};

const BASE = `
  INSERT INTO "user" (id, name, email) VALUES
    ('${OWNER}', 'Owner', 'o-0045@test.com'), ('${COLLEAGUE}', 'Colleague', 'c-0045@test.com'),
    ('${OTHER_OWNER}', 'Other', 'x-0045@test.com');
  INSERT INTO organizations (id, name, slug) VALUES
    ('${ORG}', 'Mig 0045', 'mig0045'), ('${OTHER_ORG}', 'Mig 0045 other', 'mig0045-other');
  INSERT INTO org_members (org_id, user_id, role) VALUES
    ('${ORG}', '${OWNER}', 'owner'), ('${ORG}', '${COLLEAGUE}', 'member'),
    ('${OTHER_ORG}', '${OTHER_OWNER}', 'owner');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES
    ('${HERE}', '${ORG}', 'Here', true), ('${ELSEWHERE}', '${ORG}', 'Elsewhere', false),
    ('${THIRD}', '${ORG}', 'Third', false),
    ('${OTHER_HOME}', '${OTHER_ORG}', 'Home', true), ('${OTHER_SECOND}', '${OTHER_ORG}', 'Second', false);
  INSERT INTO packages (id, org_id, type, source, home_space_id, draft_manifest) VALUES
    ('${INTEGRATION}', '${ORG}', 'integration', 'local', '${HERE}', NULL),
    ('${AGENT}', '${ORG}', 'agent', 'local', '${HERE}', '${JSON.stringify(agentManifest)}'::jsonb),
    ('${UNDECLARING}', '${ORG}', 'agent', 'local', '${HERE}', NULL),
    ('${PUBLISHED}', '${ORG}', 'agent', 'local', '${HERE}', NULL),
    ('${THEIR_AGENT}', '${OTHER_ORG}', 'agent', 'local', '${OTHER_HOME}',
      '${JSON.stringify({ ...agentManifest, name: THEIR_AGENT })}'::jsonb);
  INSERT INTO packages (id, org_id, type, source, home_space_id, ephemeral) VALUES
    ('${SHADOW}', '${ORG}', 'agent', 'local', '${HERE}', true);
`;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** SQL fixtures accumulated by the case, ids handed back. */
class Fixture {
  readonly sql: string[] = [];
  private seq = 0;
  /** Minutes since the first run: each seeded run starts one after the previous. */
  private minute = 0;

  /** An org-scoped connection made in `madeIn`; `scoped`: space-scoped there, `client` its client. */
  connection(
    madeIn: string,
    opts: {
      scoped?: boolean;
      client?: string;
      userId?: string;
      orgId?: string;
      createdAt?: string;
    } = {},
  ): string {
    const id = uuid(1000 + this.seq++);
    this.sql.push(`INSERT INTO integration_connections
      (id, integration_package_id, auth_key, account_id, org_id, space_id, origin_space_id,
       user_id, credentials_encrypted, client_ref, label, created_at)
      VALUES ('${id}', '${INTEGRATION}', 'primary', 'acct-${id.slice(-4)}', '${opts.orgId ?? ORG}',
        ${opts.scoped ? `'${madeIn}'` : "NULL"}, ${opts.scoped ? "NULL" : `'${madeIn}'`},
        '${opts.userId ?? OWNER}', 'x', ${opts.client ? `'${opts.client}'` : "NULL"},
        'Connexion ${id.slice(-4)}', '${opts.createdAt ?? "2026-01-01T00:00:00Z"}');`);
    return id;
  }

  /**
   * A space-tier client of the integration: the connections it mints serve that space only.
   * `autoProvisioned`: one `0043` still has to promote.
   */
  spaceClient(spaceId: string, opts: { autoProvisioned?: boolean } = {}): string {
    const id = uuid(2000 + this.seq++);
    const auto = opts.autoProvisioned ?? false;
    this.sql.push(`INSERT INTO integration_oauth_clients
      (id, org_id, space_id, integration_package_id, auth_key, client_id, client_secret_encrypted,
       token_endpoint_auth_method, auto_provisioned)
      VALUES ('${id}', '${ORG}', '${spaceId}', '${INTEGRATION}', 'primary', 'cid-${id.slice(-4)}',
        ${auto ? "''" : "'x'"}, ${auto ? "'none'" : "NULL"}, ${auto});`);
    return id;
  }

  /** A run that bound `connectionId`; `opts` aside: the member's, of AGENT, in HERE, by default. */
  boundRun(
    connectionId: string,
    opts: {
      source?: string;
      agentId?: string;
      userId?: string;
      spaceId?: string;
      orgId?: string;
      scheduleId?: string;
      /** A second connection of the integration the same run bound. */
      alsoBound?: string;
    } = {},
  ): void {
    const bound = (id: string) => ({
      connectionId: id,
      source: opts.source ?? "fallback_auto",
      label: "Connexion",
      accountId: "acct",
    });
    const resolved = {
      [INTEGRATION]: opts.alsoBound
        ? [bound(connectionId), bound(opts.alsoBound)]
        : [bound(connectionId)],
    };
    this.sql.push(`INSERT INTO runs
      (id, package_id, org_id, space_id, user_id, schedule_id, started_at, resolved_connections)
      VALUES ('run_0045_${this.seq++}', '${opts.agentId ?? AGENT}', '${opts.orgId ?? ORG}',
        '${opts.spaceId ?? HERE}', '${opts.userId ?? OWNER}',
        ${opts.scheduleId ? `'${opts.scheduleId}'` : "NULL"},
        '2026-02-01T00:00:00Z'::timestamptz + interval '${this.minute++} minutes',
        '${JSON.stringify(resolved)}'::jsonb);`);
  }

  /** One connection made `HERE`, one made `ELSEWHERE`. */
  bothSpaces(): { made: string; other: string } {
    return { made: this.connection(HERE), other: this.connection(ELSEWHERE) };
  }

  /** A schedule of the member on AGENT in HERE, naming no set unless `overrides` says so. */
  schedule(
    opts: {
      packageId?: string;
      spaceId?: string;
      enabled?: boolean;
      overrides?: Record<string, string[]>;
    } = {},
  ): string {
    const id = `sch_0045_${this.seq++}`;
    this.sql.push(`INSERT INTO package_schedules
      (id, package_id, user_id, org_id, space_id, cron_expression, enabled, next_run_at, connection_overrides)
      VALUES ('${id}', '${opts.packageId ?? AGENT}', '${OWNER}', '${ORG}', '${opts.spaceId ?? HERE}',
        '0 * * * *', ${opts.enabled ?? true}, now(),
        ${opts.overrides ? `'${JSON.stringify(opts.overrides)}'::jsonb` : "NULL"});`);
    return id;
  }

  pin(userId: string | null, connectionId: string): void {
    this.sql.push(`INSERT INTO integration_pins
      (space_id, package_id, integration_package_id, user_id, connection_ids)
      VALUES ('${HERE}', '${AGENT}', '${INTEGRATION}', ${userId ? `'${userId}'` : "NULL"},
        ARRAY['${connectionId}']::uuid[]);`);
  }

  raw(statement: string): void {
    this.sql.push(statement);
  }
}

const tempDir = useTempDirs();
const database = (f: Fixture) =>
  floorDataDir({
    through: "0125_space_package_oauth_client_defaults",
    fixture: BASE + f.sql.join("\n"),
    dir: tempDir("pglite-0045-"),
  });
const run = (dataDir: string, apply: boolean) =>
  runMigrationScript(SCRIPT, dataDir, { apply, cwd: tempDir("cwd-0045-") });
const query = (dataDir: string, sql: string) =>
  inspectDataDir(dataDir, (pg) => rows<Record<string, unknown>>(pg, sql));

const pinRows = (dataDir: string) =>
  query(
    dataDir,
    `SELECT space_id, package_id, integration_package_id, user_id, connection_ids
     FROM integration_pins ORDER BY space_id, user_id`,
  );
const pinAudits = (dataDir: string) =>
  query(
    dataDir,
    `SELECT org_id, space_id, actor_type, resource_id, after FROM audit_events
     WHERE action = 'integration.member_pin.upserted'`,
  );

const on = `${AGENT} / ${INTEGRATION}`;
const pinLine = (connectionId: string) =>
  `  pin ${on} → ${connectionId} (space ${HERE}, member ${OWNER})`;
const scheduleLine = (id: string, verdict: string, space = HERE) =>
  `  schedule ${id}: ${on} (space ${space}, member ${OWNER}) — ${verdict}`;
const THROUGH_PIN = "binds through the pin";
const NO_PIN = "no pin: name the set";

describe("0045 — the connection made in a space pinned for the agents binding it by default", () => {
  it("pins it on --apply only, once, a schedule's fire counting as a run of the member", async () => {
    const f = new Fixture();
    const { made } = f.bothSpaces();
    const unnamed = f.schedule();
    f.schedule({ overrides: { [INTEGRATION]: [made] } });
    f.schedule({ enabled: false });
    f.boundRun(made, { scheduleId: unnamed });
    const dataDir = await database(f);

    let lines = run(dataDir, false);
    expect(lines[0]).toBe("0045 — DRY RUN");
    expect(lines[1]).toStartWith("database: ");
    expect(lines[2]).toBe("left to widen (0041): 0");
    expect(lines[3]).toBe("space-tier auto clients left (0043): 0");
    expect(lines).toContain(pinLine(made));
    expect(lines).toContain(scheduleLine(unnamed, THROUGH_PIN));
    expect(lines).toContain("pins: 1");
    expect(lines).toContain("schedules with no pin: 0");
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await pinRows(dataDir)).toEqual([]);
    expect(await pinAudits(dataDir)).toEqual([]);

    lines = run(dataDir, true);
    const orgLine = `org ${ORG}: pinned 1, schedules naming no set 1`;
    expect(lines).toContain(orgLine);
    expect(lines.indexOf("pins: 1")).toBeGreaterThan(lines.indexOf(orgLine));
    expect(lines).toContain(pinLine(made));
    expect(lines).toContain(scheduleLine(unnamed, THROUGH_PIN));
    expect(lines.at(-1)).toBe("0045: APPLIED — committed.");
    expect(await pinRows(dataDir)).toEqual([
      {
        space_id: HERE,
        package_id: AGENT,
        integration_package_id: INTEGRATION,
        user_id: OWNER,
        connection_ids: [made],
      },
    ]);
    expect(await pinAudits(dataDir)).toEqual([
      {
        org_id: ORG,
        space_id: HERE,
        actor_type: "system",
        resource_id: `${INTEGRATION}#${AGENT}`,
        after: { connectionIds: [made], userId: OWNER, reason: "migrated" },
      },
    ]);

    lines = run(dataDir, true);
    expect(lines).toContain("pins: 0");
    expect(lines).toContain("left to pin: 0");
    expect(lines).toContain(scheduleLine(unnamed, THROUGH_PIN));
    expect(await pinRows(dataDir)).toHaveLength(1);
    expect(await pinAudits(dataDir)).toHaveLength(1);
  }, 60_000);

  it("refuses while 0041 has a connection left to widen, writing nothing", async () => {
    const f = new Fixture();
    f.boundRun(f.bothSpaces().made);
    f.connection(ELSEWHERE, { scoped: true });
    const dataDir = await database(f);

    const { exitCode, lines } = runMigrationScriptRefused(SCRIPT, dataDir, {
      apply: true,
      cwd: tempDir("cwd-0045-"),
    });
    expect(exitCode).toBe(1);
    expect(lines).toContain("left to widen (0041): 1");
    expect(lines).toContain("space-tier auto clients left (0043): 0");
    expect(lines.at(-1)).toStartWith("0045: FAILED — 0041 or 0043 has work left");
    expect(await pinRows(dataDir)).toEqual([]);
    expect(await pinAudits(dataDir)).toEqual([]);
  }, 60_000);

  it("refuses while 0043 has a space-tier auto client left to promote, writing nothing", async () => {
    const f = new Fixture();
    f.boundRun(f.bothSpaces().made);
    f.spaceClient(ELSEWHERE, { autoProvisioned: true });
    const dataDir = await database(f);

    const { exitCode, lines } = runMigrationScriptRefused(SCRIPT, dataDir, {
      apply: true,
      cwd: tempDir("cwd-0045-"),
    });
    expect(exitCode).toBe(1);
    expect(lines).toContain("left to widen (0041): 0");
    expect(lines).toContain("space-tier auto clients left (0043): 1");
    expect(lines.at(-1)).toStartWith("0045: FAILED — 0041 or 0043 has work left");
    expect(await pinRows(dataDir)).toEqual([]);
    expect(await pinAudits(dataDir)).toEqual([]);
  }, 60_000);

  it("the pin is a member pin naming the connection made there, which the member still reaches there", async () => {
    const f = new Fixture();
    const { made } = f.bothSpaces();
    f.boundRun(made);
    const dataDir = await database(f);

    run(dataDir, true);
    expect(await pinRows(dataDir)).toMatchObject([
      { space_id: HERE, user_id: OWNER, connection_ids: [made] },
    ]);
    // `validatePinTargets`: the connection is the member's, of the integration, usable in the space.
    expect(
      await query(
        dataDir,
        `SELECT id FROM integration_connections c
         WHERE c.id = '${made}' AND c.user_id = '${OWNER}'
           AND c.integration_package_id = '${INTEGRATION}'
           AND c.org_id = (SELECT org_id FROM spaces WHERE id = '${HERE}')
           AND (c.space_id = '${HERE}' OR c.space_id IS NULL)`,
      ),
    ).toEqual([{ id: made }]);
  }, 60_000);

  it("lists the member's schedules with no pin, in a space they connected from or not, and writes nothing", async () => {
    const f = new Fixture();
    f.bothSpaces();
    const firing = [
      { id: f.schedule(), space: HERE },
      { id: f.schedule({ spaceId: THIRD }), space: THIRD },
    ];
    f.schedule({ packageId: UNDECLARING });
    const dataDir = await database(f);

    const lines = run(dataDir, true);
    expect(lines).toContain("pins: 0");
    expect(lines).toContain("schedules with no pin: 2");
    for (const { id, space } of firing) expect(lines).toContain(scheduleLine(id, NO_PIN, space));
    expect(lines.filter((line) => line.startsWith("  schedule "))).toHaveLength(2);
    expect(await pinRows(dataDir)).toEqual([]);
  }, 60_000);

  it("lists a schedule whose published version declares the integration its draft dropped", async () => {
    const f = new Fixture();
    f.bothSpaces();
    f.raw(`INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest)
      VALUES ('${PUBLISHED}', '1.0.0', 'sha256-x', 1,
        '${JSON.stringify({ ...agentManifest, name: PUBLISHED })}'::jsonb);`);
    const schedule = f.schedule({ packageId: PUBLISHED });
    const dataDir = await database(f);

    const lines = run(dataDir, true);
    expect(lines).toContain("pins: 0");
    expect(lines.filter((line) => line.startsWith("  schedule "))).toEqual([
      `  schedule ${schedule}: ${PUBLISHED} / ${INTEGRATION} (space ${HERE}, member ${OWNER}) — ${NO_PIN}`,
    ]);
  }, 60_000);

  describe("writes no pin and lists no schedule when", () => {
    /** `--apply` over the fixture and an enabled schedule of the member naming no set. */
    async function expectNothing(f: Fixture): Promise<void> {
      f.schedule();
      const dataDir = await database(f);
      const before = await pinRows(dataDir);
      const lines = run(dataDir, true);
      expect(lines).toContain("pins: 0");
      expect(lines.filter((line) => line.startsWith("org "))).toEqual([]);
      expect(lines.filter((line) => line.startsWith("  schedule "))).toEqual([]);
      expect(await pinRows(dataDir)).toEqual(before);
      expect(await pinAudits(dataDir)).toEqual([]);
    }

    it("the member owns one connection usable there", async () => {
      const f = new Fixture();
      f.boundRun(f.connection(HERE));
      await expectNothing(f);
    });

    it("their other connection is scoped to another space, which it does not leave", async () => {
      const f = new Fixture();
      f.boundRun(f.connection(HERE));
      f.connection(ELSEWHERE, { scoped: true, client: f.spaceClient(ELSEWHERE) });
      await expectNothing(f);
    });

    it("the space blocks the members' own connections made elsewhere", async () => {
      const f = new Fixture();
      f.raw(`INSERT INTO space_packages (space_id, package_id, enabled, block_user_connections)
        VALUES ('${HERE}', '${INTEGRATION}', true, true);`);
      f.boundRun(f.bothSpaces().made);
      await expectNothing(f);
    });

    it("the member has left the organization", async () => {
      const f = new Fixture();
      f.boundRun(f.bothSpaces().made);
      f.raw(`DELETE FROM org_members WHERE user_id = '${OWNER}';`);
      await expectNothing(f);
    });

    it("an org default names a set for the integration there", async () => {
      const f = new Fixture();
      const { made, other } = f.bothSpaces();
      f.boundRun(made);
      f.raw(`INSERT INTO integration_org_defaults (space_id, integration_package_id, connection_ids, enforce)
        VALUES ('${HERE}', '${INTEGRATION}', ARRAY['${other}']::uuid[], false);`);
      await expectNothing(f);
    });

    it("an admin pin governs the agent", async () => {
      const f = new Fixture();
      const { made } = f.bothSpaces();
      f.boundRun(made);
      f.pin(null, made);
      await expectNothing(f);
    });
  });

  describe("writes no pin, the member's schedule on the agent listed as having none, when", () => {
    async function expectNoPin(f: Fixture): Promise<void> {
      const schedule = f.schedule();
      const dataDir = await database(f);
      const lines = run(dataDir, true);
      expect(lines).toContain("pins: 0");
      expect(lines.filter((line) => line.startsWith("  schedule "))).toEqual([
        scheduleLine(schedule, NO_PIN),
      ]);
      expect(await pinRows(dataDir)).toEqual([]);
    }

    it("two of their connections were made there", async () => {
      const f = new Fixture();
      f.boundRun(f.connection(HERE));
      f.connection(HERE);
      f.connection(ELSEWHERE);
      await expectNoPin(f);
    });

    it("their other connection is shared into the space, which it reached whatever its scope", async () => {
      const f = new Fixture();
      const { made, other } = f.bothSpaces();
      f.boundRun(made);
      f.raw(`INSERT INTO integration_connection_shares (connection_id, space_id, org_id)
        VALUES ('${other}', '${HERE}', '${ORG}');`);
      await expectNoPin(f);
    });

    it("their last binding there was a launch override, after an older default one", async () => {
      const f = new Fixture();
      const { made } = f.bothSpaces();
      f.boundRun(made);
      f.boundRun(made, { source: "run_override" });
      await expectNoPin(f);
    });

    it("the default binding predates their other connection", async () => {
      const f = new Fixture();
      const made = f.connection(HERE);
      f.boundRun(made);
      f.connection(ELSEWHERE, { createdAt: "2026-03-01T00:00:00Z" });
      await expectNoPin(f);
    });

    it("the run that bound it by default was a colleague's", async () => {
      const f = new Fixture();
      f.boundRun(f.bothSpaces().made, { userId: COLLEAGUE });
      await expectNoPin(f);
    });

    it("their runs bound the connection made elsewhere by default", async () => {
      const f = new Fixture();
      f.boundRun(f.bothSpaces().other);
      await expectNoPin(f);
    });

    it("the run was an inline run's, of a shadow package", async () => {
      const f = new Fixture();
      f.boundRun(f.bothSpaces().made, { agentId: SHADOW });
      await expectNoPin(f);
    });

    it("their last default binding of the agent was in another space, none in the one made in", async () => {
      const f = new Fixture();
      f.boundRun(f.bothSpaces().made, { spaceId: ELSEWHERE });
      await expectNoPin(f);
    });

    it("the last run bound two connections of the integration, not one", async () => {
      const f = new Fixture();
      const { made, other } = f.bothSpaces();
      f.boundRun(made, { alsoBound: other });
      await expectNoPin(f);
    });

    it("the run started the very instant the other connection was created, not after it", async () => {
      const f = new Fixture();
      const made = f.connection(HERE);
      f.boundRun(made);
      f.connection(ELSEWHERE, { createdAt: "2026-02-01T00:00:00Z" });
      await expectNoPin(f);
    });
  });

  it("leaves a pin the member set as it is, their schedule binding through it", async () => {
    const f = new Fixture();
    const { made, other } = f.bothSpaces();
    f.boundRun(made);
    f.pin(OWNER, other);
    const schedule = f.schedule();
    const dataDir = await database(f);

    const lines = run(dataDir, true);
    expect(lines).toContain("pins: 0");
    expect(lines.filter((line) => line.startsWith("  schedule "))).toEqual([
      scheduleLine(schedule, THROUGH_PIN),
    ]);
    expect(await pinRows(dataDir)).toMatchObject([{ user_id: OWNER, connection_ids: [other] }]);
  }, 60_000);

  it("pins each organization in a transaction of its own, each rolled back on a dry run", async () => {
    const f = new Fixture();
    const ours = f.bothSpaces().made;
    f.boundRun(ours);
    const theirs = { orgId: OTHER_ORG, userId: OTHER_OWNER };
    const theirConnection = f.connection(OTHER_HOME, theirs);
    f.connection(OTHER_SECOND, theirs);
    f.boundRun(theirConnection, { ...theirs, agentId: THEIR_AGENT, spaceId: OTHER_HOME });
    const dataDir = await database(f);

    let lines = run(dataDir, false);
    expect(lines).toContain("pins: 2");
    for (const org of [ORG, OTHER_ORG]) {
      expect(lines).toContain(`org ${org}: pinned 1, schedules naming no set 0`);
    }
    expect(await pinRows(dataDir)).toEqual([]);

    lines = run(dataDir, true);
    expect(lines).toContain("left to pin: 0");
    expect(
      (await pinRows(dataDir)).map((pin) => (pin.connection_ids as string[])[0]).sort(),
    ).toEqual([ours, theirConnection].sort());
  }, 60_000);
});
