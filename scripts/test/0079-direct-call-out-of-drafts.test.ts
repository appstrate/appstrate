// SPDX-License-Identifier: Apache-2.0

/**
 * Script `0079` against the test database: the drafts that select `call_integration_tool`, an
 * assistant's and an ordinary agent's, lose that name alone; published versions, other drafts and
 * inline runs' shadows keep their bytes; the boot guard counts exactly what the script rewrites.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { runDirectCallOutOfDrafts } from "../migration/0079-direct-call-out-of-drafts.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find(
  (e) => e.script === "scripts/migration/0079-direct-call-out-of-drafts.ts",
)!;
const ORG = "e0000000-0000-4000-8000-000000000079";
const PLATFORM = "@appstrate/platform";
const TOOL = "call_integration_tool";

const lines: string[] = [];
const run = (apply: boolean) => runDirectCallOutOfDrafts({ apply, out: (l) => lines.push(l) });
const pending = () => ENTRY.pending(db);

/** An agent that selects `tools` of the platform's integration, beside another integration. */
const manifest = (name: string, tools: unknown) => ({
  type: "agent",
  name,
  dependencies: { integrations: { "@mig/crm": "^1.0.0", [PLATFORM]: "^1.0.0" } },
  integrations_configuration: {
    "@mig/crm": { tools: [TOOL] },
    [PLATFORM]: { tools, required: true },
  },
});

async function seedAgent(id: string, tools: unknown, ephemeral = false) {
  await db.execute(sql`INSERT INTO packages
    (id, org_id, home_space_id, type, source, draft_manifest, ephemeral)
    VALUES (${id}, ${ORG}, 'spc_0079', 'agent', 'local', ${JSON.stringify(manifest(id, tools))}::jsonb, ${ephemeral})`);
}

const stored = async () =>
  toRows<{ id: string; draft: Record<string, unknown>; lock: number }>(
    await db.execute(
      sql`SELECT id, draft_manifest AS draft, lock_version AS lock FROM packages ORDER BY id`,
    ),
  );
const versions = async () =>
  toRows<{ manifest: unknown }>(await db.execute(sql`SELECT manifest FROM package_versions`));

describe("0079 — the direct call out of the drafts", () => {
  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    await db.execute(
      sql`INSERT INTO organizations (id, name, slug) VALUES (${ORG}, 'A', 'mig0079')`,
    );
    await db.execute(sql`INSERT INTO "user" (id, name, email) VALUES ('u1', '1', 'u1@test.local')`);
    await db.execute(sql`INSERT INTO spaces (id, org_id, name, visibility, owner_user_id)
      VALUES ('spc_0079', ${ORG}, 'Mon espace', 'private', 'u1')`);
    await seedAgent("@mig/agent", ["log", TOOL, "search"]);
    await seedAgent("@mig/assistant", ["get_me", "note", TOOL]);
    await seedAgent("@mig/only", [TOOL]);
    await seedAgent("@mig/other", ["log", "search"]);
    await seedAgent("@mig/shadow", ["log", TOOL], true);
    await seedAgent("@mig/wildcard", "*");
    await db.execute(sql`UPDATE spaces SET assistant_package_id = '@mig/assistant'`);
    await db.execute(sql`INSERT INTO package_versions
      (package_id, version, integrity, artifact_size, manifest)
      VALUES ('@mig/agent', '1.0.0', 'sha256-x', 1,
        ${JSON.stringify(manifest("@mig/agent", ["log", TOOL]))}::jsonb)`);
  });

  const REWRITTEN = ["@mig/agent", "@mig/assistant", "@mig/only"].map((packageId) => ({
    orgId: ORG,
    packageId,
  }));

  it("a dry run names each draft and writes nothing, and the boot is refused", async () => {
    const before = await stored();
    expect(await run(false)).toEqual(REWRITTEN);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(await stored()).toEqual(before);
    await expect(assertNoPendingDataScripts(null, [ENTRY])).rejects.toThrow(/: 3 pending/);
  });

  it("takes the name out of the drafts alone, and a second run writes nothing", async () => {
    const before = new Map((await stored()).map((row) => [row.id, row]));
    const published = await versions();
    expect(await run(true)).toEqual(REWRITTEN);
    expect(lines.at(-1)).toContain("APPLIED");
    expect(await pending()).toBe(0);

    const after = await stored();
    const byId = new Map(after.map((row) => [row.id, row]));
    expect(byId.get("@mig/agent")!.draft).toEqual(manifest("@mig/agent", ["log", "search"]));
    expect(byId.get("@mig/assistant")!.draft).toEqual(
      manifest("@mig/assistant", ["get_me", "note"]),
    );
    expect(byId.get("@mig/only")!.draft).toEqual({
      type: "agent",
      name: "@mig/only",
      dependencies: { integrations: { "@mig/crm": "^1.0.0" } },
      integrations_configuration: { "@mig/crm": { tools: [TOOL] } },
    });
    for (const { packageId } of REWRITTEN) {
      expect(byId.get(packageId)!.lock).toBe(before.get(packageId)!.lock + 1);
    }
    for (const untouched of ["@mig/other", "@mig/shadow", "@mig/wildcard"]) {
      expect(byId.get(untouched)).toEqual(before.get(untouched)!);
    }
    expect(await versions()).toEqual(published);

    expect(await run(true)).toEqual([]);
    expect(await stored()).toEqual(after);
  });

  it("has nothing pending on a database where no draft names it", async () => {
    await db.execute(
      sql`DELETE FROM packages WHERE id IN ('@mig/agent', '@mig/only', '@mig/assistant')`,
    );
    expect(await pending()).toBe(0);
    await assertNoPendingDataScripts(null, [ENTRY]);
    expect(await run(true)).toEqual([]);
  });
});
