// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0071` against the test database: every agent manifest stored before the release first
 * served the database declares `@appstrate/sandbox`, required, each organization rewritten on its
 * own; once the release has served (the sandbox system row exists) nothing is counted or rewritten,
 * whatever is saved or published afterwards; inline-run shadows and non-agents are never touched;
 * a malformed manifest is listed and keeps the boot refused; the boot guard counts exactly what the
 * script rewrites.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { runDeclareSandbox } from "../migration/0071-declare-sandbox.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { finalizeDraftPublication } from "../../apps/api/src/services/package-versions.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0071-declare-sandbox.ts",
)!;
const SANDBOX = "@appstrate/sandbox";
const ORG_A = "e0000000-0000-4000-8000-000000000071";
const ORG_B = "e0000000-0000-4000-8000-000000000072";
const SPACE_A = "spc_0071_a";
const SPACE_B = "spc_0071_b";
const PLAIN = "@mig0071/plain"; // draft + published version, declares nothing
const OPTIONAL = "@mig0071/optional"; // declares the sandbox, not required
const DONE = "@mig0071/done"; // declares it required: left alone
const BROKEN = "@mig0071/broken"; // integrations_configuration is not an object
const OTHER = "@mig0071/other"; // organization B
const SYSTEM = "@mig0071/system"; // a system agent, no organization
const SKILL = "@mig0071/skill"; // not an agent
const SHADOW = "@mig0071/shadow"; // an inline run's ephemeral shadow (draft + version)
const MISTYPED = "@mig0071/mistyped"; // a skill row whose manifest claims `agent`

const agent = (id: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: id, type: "agent", version: "1.0.0", ...extra });

const lines: string[] = [];
const run = (apply: boolean) => runDeclareSandbox({ apply, out: (l) => lines.push(l) });
const pending = async () => {
  const err = await assertNoPendingDataScripts(null, [ENTRY]).then(
    () => null,
    (e: Error) => e,
  );
  return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
};
const query = async <T>(text: string) => toRows<T>(await db.execute(sql.raw(text)));
const draft = async (id: string) =>
  (
    await query<{ m: Record<string, any>; lock_version: number }>(
      `SELECT draft_manifest AS m, lock_version FROM packages WHERE id = '${id}'`,
    )
  )[0]!;

describe("0071 — declare the sandbox on every stored agent", () => {
  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    const fixture = `
      INSERT INTO organizations (id, name, slug) VALUES ('${ORG_A}', 'A', 'mig0071a'), ('${ORG_B}', 'B', 'mig0071b');
      INSERT INTO spaces (id, org_id, name, is_default) VALUES ('${SPACE_A}', '${ORG_A}', 'A', true),
        ('${SPACE_B}', '${ORG_B}', 'B', true);
      INSERT INTO packages (id, org_id, type, home_space_id, draft_manifest) VALUES
        ('${PLAIN}', '${ORG_A}', 'agent', '${SPACE_A}', '${agent(PLAIN, { dependencies: { integrations: { "@x/gmail": "^1.0.0" } } })}'),
        ('${OPTIONAL}', '${ORG_A}', 'agent', '${SPACE_A}', '${agent(OPTIONAL, { dependencies: { integrations: { [SANDBOX]: "~1.0.0" } }, integrations_configuration: { [SANDBOX]: { required: false, tools: ["bash"] } } })}'),
        ('${DONE}', '${ORG_A}', 'agent', '${SPACE_A}', '${agent(DONE, { dependencies: { integrations: { [SANDBOX]: "^1.0.0" } }, integrations_configuration: { [SANDBOX]: { required: true } } })}'),
        ('${BROKEN}', '${ORG_A}', 'agent', '${SPACE_A}', '${agent(BROKEN, { integrations_configuration: "oops" })}'),
        ('${OTHER}', '${ORG_B}', 'agent', '${SPACE_B}', '${agent(OTHER)}'),
        ('${SKILL}', '${ORG_B}', 'skill', '${SPACE_B}', '{"name": "${SKILL}", "type": "skill"}'),
        ('${MISTYPED}', '${ORG_B}', 'skill', '${SPACE_B}', '${agent(MISTYPED)}');
      INSERT INTO packages (id, org_id, type, ephemeral, draft_manifest) VALUES
        ('${SHADOW}', '${ORG_A}', 'agent', true, '${agent(SHADOW)}');
      INSERT INTO packages (id, type, source, draft_manifest) VALUES
        ('${SYSTEM}', 'agent', 'system', '${agent(SYSTEM)}');
      INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest) VALUES
        ('${PLAIN}', '1.0.0', 'sha256-x', 1, '${agent(PLAIN)}'),
        ('${SHADOW}', '1.0.0', 'sha256-s', 1, '${agent(SHADOW)}')`;
    for (const statement of fixture.split(";")) await db.execute(sql.raw(statement));
  });

  it("a dry run reports per organization and writes nothing", async () => {
    // PLAIN (draft + version), OPTIONAL, BROKEN, OTHER, SYSTEM.
    expect(await pending()).toBe(6);
    const rows = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    const rewritten = (orgId: string | null, store: string) =>
      rows.find((r) => r.orgId === orgId && r.store === store)?.rewritten;
    expect(rewritten(ORG_A, "packages")).toBe(2);
    expect(rewritten(ORG_A, "package_versions")).toBe(1);
    expect(rewritten(ORG_B, "packages")).toBe(1);
    expect(rewritten(null, "packages")).toBe(1);
    expect(rows.find((r) => r.orgId === ORG_A && r.store === "packages")?.malformed).toEqual([
      `${BROKEN} (draft)`,
    ]);
    expect(await pending()).toBe(6);
    expect((await draft(PLAIN)).m.integrations_configuration).toBeUndefined();
  });

  it("declares the sandbox required, keeps what each manifest had, and indexes the version", async () => {
    await expect(run(true)).rejects.toThrow("manifests are left");
    // BROKEN keeps the guard up; every well-formed manifest is committed.
    expect(await pending()).toBe(1);

    const plain = await draft(PLAIN);
    expect(plain.m.dependencies.integrations).toEqual({
      "@x/gmail": "^1.0.0",
      [SANDBOX]: "^1.0.0",
    });
    expect(plain.m.integrations_configuration).toEqual({ [SANDBOX]: { required: true } });
    expect(plain.lock_version).toBe(2);
    const optional = await draft(OPTIONAL);
    expect(optional.m.dependencies.integrations[SANDBOX]).toBe("~1.0.0");
    expect(optional.m.integrations_configuration[SANDBOX]).toEqual({
      required: true,
      tools: ["bash"],
    });
    expect((await draft(DONE)).lock_version).toBe(1);
    expect((await draft(BROKEN)).m.integrations_configuration).toBe("oops");
    expect((await draft(OTHER)).m.integrations_configuration[SANDBOX]).toEqual({ required: true });
    expect((await draft(SYSTEM)).m.integrations_configuration[SANDBOX]).toEqual({ required: true });
    expect((await draft(SKILL)).m.dependencies).toBeUndefined();
    expect((await draft(MISTYPED)).m.dependencies).toBeUndefined();
    expect((await draft(SHADOW)).m.dependencies).toBeUndefined();

    const [version] = await query<{ m: Record<string, any> }>(
      `SELECT manifest AS m FROM package_versions WHERE package_id = '${PLAIN}'`,
    );
    expect(version!.m.integrations_configuration[SANDBOX]).toEqual({ required: true });
    const [shadowVersion] = await query<{ m: Record<string, any> }>(
      `SELECT manifest AS m FROM package_versions WHERE package_id = '${SHADOW}'`,
    );
    expect(shadowVersion!.m.dependencies).toBeUndefined();
    expect(
      await query(`SELECT dep_scope, dep_name, dep_type, version_range
        FROM package_version_dependencies`),
    ).toEqual([
      {
        dep_scope: "@appstrate",
        dep_name: "sandbox",
        dep_type: "integration",
        version_range: "^1.0.0",
      },
    ]);

    // Fixed by hand, the next run clears the guard; the one after writes nothing.
    await db.execute(
      sql.raw(`UPDATE packages SET draft_manifest = draft_manifest - 'integrations_configuration'
        WHERE id = '${BROKEN}'`),
    );
    await run(true);
    expect(await pending()).toBe(0);
    const again = await run(true);
    expect(again).toEqual([]);
  });

  it("selects no package without a draft, and declares on its published version", async () => {
    const NULL_PUB = "@mig0071/null-pub"; // no draft, a published version declaring nothing
    await query(`DELETE FROM packages WHERE id = '${BROKEN}'`);
    await query(`INSERT INTO packages (id, org_id, type, home_space_id, draft_manifest)
      VALUES ('${NULL_PUB}', '${ORG_A}', 'agent', '${SPACE_A}', NULL)`);
    await query(`INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest)
      VALUES ('${NULL_PUB}', '1.0.0', 'sha256-n', 1, '${agent(NULL_PUB)}')`);
    const before = await draft(NULL_PUB);
    // The six of the fixture less BROKEN, plus NULL_PUB's version alone.
    expect(await pending()).toBe(6);
    await run(true);
    expect(await pending()).toBe(0);
    const after = await draft(NULL_PUB);
    expect(after.m).toBeNull();
    expect(after.lock_version).toBe(before.lock_version);
    const [version] = await query<{ m: Record<string, any> }>(
      `SELECT manifest AS m FROM package_versions WHERE package_id = '${NULL_PUB}'`,
    );
    expect(version!.m.integrations_configuration[SANDBOX]).toEqual({ required: true });
  });

  it("counts no package whose only manifest is a NULL draft, before or after", async () => {
    const NULL_ONLY = "@mig0071/null-only";
    await query(`DELETE FROM packages`);
    await query(`INSERT INTO packages (id, org_id, type, home_space_id, draft_manifest)
      VALUES ('${NULL_ONLY}', '${ORG_A}', 'agent', '${SPACE_A}', NULL)`);
    expect(await pending()).toBe(0);
    expect(await run(true)).toEqual([]);
    expect(await pending()).toBe(0);
    expect((await draft(NULL_ONLY)).m).toBeNull();
  });

  it("reports a manifest that is not an object as malformed and leaves it", async () => {
    const JSON_NULL = "@mig0071/json-null";
    const LIST = "@mig0071/list";
    await query(`DELETE FROM packages WHERE id = '${BROKEN}'`);
    await query(`INSERT INTO packages (id, org_id, type, home_space_id, draft_manifest) VALUES
      ('${JSON_NULL}', '${ORG_A}', 'agent', '${SPACE_A}', 'null'::jsonb),
      ('${LIST}', '${ORG_A}', 'agent', '${SPACE_A}', '[]'::jsonb)`);
    expect(await pending()).toBe(7);
    await expect(run(true)).rejects.toThrow("manifests are left");
    expect(lines).toContain("malformed (fix by hand, then re-run):");
    expect(lines).toContain(`  ${ORG_A}: ${JSON_NULL} (draft)`);
    expect(lines).toContain(`  ${ORG_A}: ${LIST} (draft)`);
    // `--apply` commits the rest and exits on what is left: the two, still counted.
    expect(await pending()).toBe(2);
    expect((await draft(JSON_NULL)).m).toBeNull();
    expect((await draft(LIST)).m).toEqual([]);
  });

  it("counts and rewrites nothing once the release has served, a re-import and publish included", async () => {
    await db.execute(
      sql.raw(`UPDATE packages SET draft_manifest = draft_manifest - 'integrations_configuration'
        WHERE id = '${BROKEN}'`),
    );
    await run(true);
    expect(await pending()).toBe(0);
    // The release's boot syncs the sandbox system package: the window is closed from here on.
    await db.execute(
      sql.raw(
        `INSERT INTO packages (id, type, source) VALUES ('${SANDBOX}', 'integration', 'system')`,
      ),
    );
    // The same pre-release archive imported again (its manifest declares no sandbox), then
    // published: the publication settles the draft's `updated_at` back to the version's
    // `created_at`, before the sandbox row's — no timestamp may reopen the window.
    await db.execute(
      sql.raw(`UPDATE packages SET draft_manifest = '${agent(PLAIN)}', updated_at = now()
        WHERE id = '${PLAIN}'`),
    );
    await db.execute(
      sql.raw(
        `UPDATE package_versions SET manifest = '${agent(PLAIN)}' WHERE package_id = '${PLAIN}'`,
      ),
    );
    const [row] = await query<{ id: number; lock_version: number }>(
      `SELECT v.id, p.lock_version FROM package_versions v JOIN packages p ON p.id = v.package_id
        WHERE v.package_id = '${PLAIN}'`,
    );
    await finalizeDraftPublication({
      packageId: PLAIN,
      orgId: ORG_A,
      lockVersion: row!.lock_version,
      versionId: row!.id,
    });
    const [settled] = await query<{ before: boolean }>(
      `SELECT p.updated_at < sb.created_at AS before FROM packages p, packages sb
        WHERE p.id = '${PLAIN}' AND sb.id = '${SANDBOX}'`,
    );
    expect(settled!.before).toBe(true);
    // A new agent saved after the release, without the sandbox, is a choice too.
    await db.execute(
      sql.raw(`INSERT INTO packages (id, org_id, type, home_space_id, draft_manifest)
        VALUES ('@mig0071/later', '${ORG_A}', 'agent', '${SPACE_A}', '${agent("@mig0071/later")}')`),
    );

    expect(await pending()).toBe(0);
    expect(await run(true)).toEqual([]);
    expect((await draft(PLAIN)).m.integrations_configuration).toBeUndefined();
  });
});
