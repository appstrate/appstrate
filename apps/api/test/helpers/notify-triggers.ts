// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  API_KEY_REVOKE_TRIGGER,
  authzChangeTriggers,
  credentialRevokedTriggers,
  MEMBERSHIP_TRIGGERS,
  resourceChangeTriggers,
} from "@appstrate/db/notify";
import { db } from "./db.ts";

/**
 * Drop every trigger `createNotifyTriggers` installs, so a file that installed them does not leak
 * NOTIFY traffic into the files the same Bun process runs after it.
 */
export async function dropNotifyTriggers(): Promise<void> {
  await db.execute(sql`DROP TRIGGER IF EXISTS runs_notify_insert_trigger ON runs`);
  await db.execute(sql`DROP TRIGGER IF EXISTS runs_notify_update_trigger ON runs`);
  await db.execute(sql`DROP TRIGGER IF EXISTS run_logs_notify_trigger ON run_logs`);
  await db.execute(
    sql`DROP TRIGGER IF EXISTS transcript_entries_notify_trigger ON transcript_entries`,
  );
  await db.execute(
    sql`DROP TRIGGER IF EXISTS integration_connections_notify_trigger ON integration_connections`,
  );
  for (const { name, table } of [
    ...MEMBERSHIP_TRIGGERS,
    ...resourceChangeTriggers(),
    ...authzChangeTriggers(),
    ...credentialRevokedTriggers(),
    API_KEY_REVOKE_TRIGGER,
  ]) {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`));
  }
}
