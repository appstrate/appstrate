// SPDX-License-Identifier: Apache-2.0

/**
 * `0140_drop_retired_columns.sql` on the chain through `0139`. It refuses, applying nothing, while
 * a stored row still needs what it removes, and says what to do; on a settled database it applies
 * and keeps the rows.
 */

import { expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const FLOOR = "0139_run_stall_sweep_active_runs";
const migration = async () =>
  (
    await Bun.file(
      new URL("../../../../packages/db/drizzle/0140_drop_retired_columns.sql", import.meta.url),
    ).text()
  ).replaceAll("--> statement-breakpoint", "");

const org = "01400000-0000-4000-a000-000000000001";
const config = "01400000-0000-4000-a000-000000000002";
const SEED = `
  INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Fixtures', 'fixtures');
  INSERT INTO spaces (id, org_id, name, is_default) VALUES ('spc_0140', '${org}', 'Home', true);
  INSERT INTO packages (id, type) VALUES ('@test/pkg-0140', 'skill');
  INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest)
    VALUES ('@test/pkg-0140', '1.0.0', 'sha256-x', 1, '{}');
  INSERT INTO model_configs (id, org_id, label, provider_id)
    VALUES ('${config}', '${org}', 'Config', 'openai');
  INSERT INTO model_provider_credentials (org_id, label, provider_id, credentials_encrypted, config_id)
    VALUES ('${org}', 'Key', 'openai', 'x', '${config}');
  INSERT INTO org_models (org_id, label, model_id, config_id)
    VALUES ('${org}', 'Model', 'gpt', '${config}');
  INSERT INTO webhooks (id, level, org_id, url, events, secret)
    VALUES ('wh_0140', 'org', '${org}', 'https://example.com', '{run.success}', 'x');
  INSERT INTO webhook_deliveries (webhook_id, event_id, event_type, status)
    VALUES ('wh_0140', 'evt_1', 'run.success', 'success');`;

const RETIRED = `
  SELECT table_name || '.' || column_name AS name FROM information_schema.columns
  WHERE (table_name, column_name) IN (
    ('package_shares', 'package_id'), ('model_provider_credentials', 'base_url_override'),
    ('org_models', 'provider_id'), ('org_models', 'credential_id'), ('org_models', 'source'),
    ('package_versions', 'yanked'), ('package_versions', 'yanked_reason'))`;

async function atFloor(run: (pg: PGlite, apply: () => Promise<unknown>) => Promise<void>) {
  const pg = await journalPGlite({ through: FLOOR });
  try {
    await pg.exec(SEED);
    const sql = await migration();
    await run(pg, () => pg.transaction((tx) => tx.exec(sql)));
  } finally {
    await pg.close();
  }
}

for (const { row, sql, says } of [
  {
    row: "a package share",
    sql: `INSERT INTO package_shares (package_id, space_id) VALUES ('@test/pkg-0140', 'spc_0140')`,
    says: [
      "1 package share(s) remain",
      "scripts/migration/0048-fold-package-shares.ts --apply from the release tag v1.0.0-beta.75",
    ],
  },
  {
    row: "a model connection without a configuration",
    sql: `UPDATE model_provider_credentials SET config_id = NULL`,
    says: [
      "1 model connection(s) and 0 organization model(s) have no configuration",
      "scripts/migration/0062-model-configs.ts --apply from the release tag v1.0.0-beta.75",
    ],
  },
  {
    row: "an organization model without a configuration",
    sql: `UPDATE org_models SET config_id = NULL`,
    says: [
      "0 model connection(s) and 1 organization model(s) have no configuration",
      "scripts/migration/0062-model-configs.ts --apply from the release tag v1.0.0-beta.75",
    ],
  },
  {
    row: "a yanked version",
    sql: `UPDATE package_versions SET yanked = true`,
    says: ["(first: @test/pkg-0140 1.0.0)", "delete each of them from its version history"],
  },
  {
    row: "a pending webhook delivery",
    sql: `UPDATE webhook_deliveries SET status = 'pending'`,
    says: ["stored as pending", "delete those rows of webhook_deliveries"],
  },
]) {
  it(`refuses to apply while the database holds ${row}`, () =>
    atFloor(async (pg, apply) => {
      await pg.exec(sql);
      const refused = apply();
      for (const text of says) await expect(refused).rejects.toThrow(text);
      expect((await pg.query(RETIRED)).rows).toHaveLength(7);
    }));
}

it("applies on a settled database and keeps every row", () =>
  atFloor(async (pg, apply) => {
    await apply();
    expect((await pg.query(RETIRED)).rows).toEqual([]);
    for (const table of [
      "model_provider_credentials",
      "org_models",
      "package_versions",
      "webhook_deliveries",
    ]) {
      expect((await pg.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 1 }]);
    }
    await expect(pg.exec(`UPDATE org_models SET config_id = NULL`)).rejects.toThrow("not-null");
    await expect(pg.exec(`UPDATE webhook_deliveries SET status = 'pending'`)).rejects.toThrow(
      "webhook_deliveries_status_valid",
    );
  }));
