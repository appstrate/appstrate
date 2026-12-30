// SPDX-License-Identifier: Apache-2.0

/**
 * Lock-order tests on a real PostgreSQL. PGlite runs one statement at a time, so two concurrent
 * requests pass whether or not the locks exist: a test that means to discriminate holds a lock
 * in an open transaction, starts the writer, proves through `pg_locks` that the writer is
 * WAITING on it, then releases. Callers skip on `isEmbeddedDb`.
 */

import { sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import type { Tx } from "../../src/lib/db-helpers.ts";

/** The backend pid of the transaction `tx`, to hand to {@link waitsOn}. */
export async function backendPid(tx: Pick<typeof db, "execute">): Promise<number> {
  return toRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
}

/** `write`, for the test to read once the lock is released: refused before that, it is no crash. */
export function quiet<T>(write: Promise<T>): Promise<T> {
  write.catch(() => {});
  return write;
}

/** Resolves once `waiters` other backends wait on `blockerPid` for a lock; throws after 5 s. */
export async function waitsOn(blockerPid: number, waiters = 1): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const rows = toRows<{ waiting: boolean }>(
      await db.execute(
        sql`SELECT count(DISTINCT pid) >= ${waiters} AS waiting FROM pg_locks
          WHERE NOT granted AND ${blockerPid} = ANY(pg_blocking_pids(pid))`,
      ),
    );
    if (rows[0]!.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error("the concurrent write never waited on the blocker");
}

/**
 * Resolves once `n` transactions wait for a lock, whoever holds it. Of this database: the other test
 * processes have theirs on the same server.
 */
export async function waiting(n: number): Promise<void> {
  for (let left = 500; left > 0; left -= 1) {
    const [row] = toRows<{ n: number }>(
      await db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`),
    );
    if (row!.n >= n) return;
    await Bun.sleep(10);
  }
  throw new Error(`${n} transactions never waited`);
}

/** Transactions a test holds open. `releaseAll` in `afterEach`: a failed test would hold the base. */
export function heldTransactions() {
  let open: (() => Promise<void>)[] = [];
  return {
    /** Hold `take`'s locks until `release`, which runs `then` in the same transaction and commits. */
    async holding(take: (tx: Tx) => Promise<unknown>, then?: (tx: Tx) => Promise<unknown>) {
      const ready = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      const held = db.transaction(async (tx) => {
        await take(tx);
        ready.resolve(await backendPid(tx));
        await gate.promise;
        await then?.(tx);
      });
      held.catch(ready.reject);
      const release = async () => {
        gate.resolve();
        await held;
      };
      open.push(release);
      return { pid: await ready.promise, release };
    },
    async releaseAll() {
      await Promise.allSettled(open.map((release) => release()));
      open = [];
    },
  };
}
