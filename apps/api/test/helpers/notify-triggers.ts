// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  API_KEY_REVOKE_TRIGGER,
  authzChangeTriggers,
  credentialRevokedTriggers,
  MEMBERSHIP_TRIGGERS,
  resourceChangeTriggers,
} from "@appstrate/db/notify";
import { listenClient } from "@appstrate/db/client";
import { db } from "./db.ts";

/**
 * Drop every trigger `createNotifyTriggers` installs, so a file that installed them does not leak
 * NOTIFY traffic into the files the same Bun process runs after it.
 */
export async function dropNotifyTriggers(): Promise<void> {
  await db.execute(sql`DROP TRIGGER IF EXISTS runs_notify_insert_trigger ON runs`);
  await db.execute(sql`DROP TRIGGER IF EXISTS runs_notify_update_trigger ON runs`);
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

const MARK_CHANNEL = "test_mark";
const marks = new Map<string, () => void>();
let listening: Promise<void> | undefined;

/** Resolves once this process received every notification sent so far: they arrive in order. */
export async function notificationsDelivered(): Promise<void> {
  await (listening ??= listenClient.listen(MARK_CHANNEL, (mark) => marks.get(mark)?.()));
  const mark = crypto.randomUUID();
  const { promise, resolve } = Promise.withResolvers<void>();
  marks.set(mark, resolve);
  await db.execute(sql`SELECT pg_notify(${MARK_CHANNEL}, ${mark})`);
  await promise;
  marks.delete(mark);
}
