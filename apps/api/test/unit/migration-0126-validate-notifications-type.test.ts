// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";

const ORG = "01260000-0000-4000-a000-000000000001";

const migration = (file: string) =>
  Bun.file(new URL(`../../../../packages/db/drizzle/${file}.sql`, import.meta.url))
    .text()
    .then((sql) => sql.replaceAll("--> statement-breakpoint", ""));

async function validated(pg: PGlite): Promise<boolean> {
  const { rows } = await pg.query<{ convalidated: boolean }>(
    "SELECT convalidated FROM pg_constraint WHERE conname = 'notifications_type_valid'",
  );
  return rows[0]!.convalidated;
}

/** A retired-kind notice, as a database where script 0059 never ran still holds. */
async function seedRetiredNotice(pg: PGlite): Promise<void> {
  const { rows } = await pg.query<{ def: string }>(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notifications_type_valid'",
  );
  await pg.exec(`
    INSERT INTO organizations (id,name,slug) VALUES ('${ORG}','Fixtures','fixtures');
    INSERT INTO spaces (id,org_id,name,is_default) VALUES ('space_a','${ORG}','One',true);
    ALTER TABLE notifications DROP CONSTRAINT notifications_type_valid;
    INSERT INTO notifications (org_id,space_id,recipient_type,recipient_id,type)
      VALUES ('${ORG}','space_a','user','member','package_shared');
    ALTER TABLE notifications ADD CONSTRAINT notifications_type_valid ${rows[0]!.def};
  `);
}

describe("notifications_type_valid across 0124 and 0126", () => {
  it("0124 applies over a retired-kind notice and leaves the CHECK unvalidated", async () => {
    const pg = await journalPGlite({ through: "0123_invitation_declined" });
    try {
      await seedRetiredNotice(pg);
      await pg.exec(await migration("0124_scope_sets_and_connection_requests"));
      expect(await validated(pg)).toBe(false);
    } finally {
      await pg.close();
    }
  });

  it("0126 stops with the remedy while a retired-kind notice remains, then validates", async () => {
    const pg = await journalPGlite({ through: "0125_space_package_oauth_client_defaults" });
    const sql = await migration("0126_validate_notifications_type");
    try {
      await seedRetiredNotice(pg);
      await expect(pg.exec(sql)).rejects.toThrow(/0059-personal-space-audience/);
      expect(await validated(pg)).toBe(false);

      await pg.exec("DELETE FROM notifications WHERE type = 'package_shared'");
      await pg.exec(sql);
      expect(await validated(pg)).toBe(true);
    } finally {
      await pg.close();
    }
  });
});
