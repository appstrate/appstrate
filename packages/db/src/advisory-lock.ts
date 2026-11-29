// SPDX-License-Identifier: Apache-2.0

import type { ReservedSql, Sql } from "postgres";

/**
 * Run `work` holding the session-level advisory lock `key`. `session` must be ONE connection (a
 * `max: 1` client, or a connection from `reservePgConnection`): lock and unlock must reach the same
 * backend. A failed unlock is ignored — the lock then lives until that session ends.
 */
export async function withSessionAdvisoryLock<T>(
  session: Sql | ReservedSql,
  key: bigint,
  work: () => Promise<T>,
): Promise<T> {
  await session`SELECT pg_advisory_lock(${String(key)}::bigint)`;
  try {
    return await work();
  } finally {
    await session`SELECT pg_advisory_unlock(${String(key)}::bigint)`.catch(() => {});
  }
}
