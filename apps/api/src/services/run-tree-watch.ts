// SPDX-License-Identifier: Apache-2.0

/**
 * What a hosted run's loop knows of the runs it launched with `start_run`: the runner's
 * {@link ChildRunPort}, held for the loop's lifetime (`run-launcher/in-process.ts`).
 *
 * An end is observed the way a waiting `start_run` call observes one, `waitForRunTerminal`: the
 * `run_update` notification, which reaches every instance, then the shared fallback poll. Only the
 * direct children a call did not return are followed (`follow`): a child the call waited for is
 * the call's result, never a notice. The living descendants are read from the tree's rows, so a
 * grandchild counts wherever it runs.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ChildRunEnd, ChildRunPort, LivingRun } from "@appstrate/runner-pi";
import { logger } from "../lib/logger.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { readChildRun } from "./run-tree-tools.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";

/** The longest a single wait is armed (`setTimeout`'s ceiling): the watch's close ends it first. */
const WAIT_BOUND_MS = 2 ** 31 - 1;

export interface RunTreeWatch extends ChildRunPort {
  /** The run launched a child: from now on its tree is read. */
  launched(): void;
  /** Tell the run when this child ends. Idempotent. */
  follow(runId: string): void;
  /** Stops every wait. The loop has ended: nothing is told any more. */
  close(): void;
}

export function watchRunTree(
  run: { id: string } & SpaceScope,
  seat: Pick<RunSeat, "whileWaiting">,
): RunTreeWatch {
  const scope: SpaceScope = { orgId: run.orgId, spaceId: run.spaceId };
  const closing = new AbortController();
  const ready: ChildRunEnd[] = [];
  // Every child followed, and those whose end is not ready yet (running, or its result being read).
  const told = new Set<string>();
  const followed = new Set<string>();
  const listeners = new Set<() => void>();
  const wakers = new Set<() => void>();
  // Bumped by every change a waiter could have missed between its read and its wait.
  let version = 0;
  let launched = false;
  let root: string | undefined;

  const changed = (): void => {
    version += 1;
    for (const wake of [...wakers]) wake();
  };

  const observe = async (runId: string): Promise<void> => {
    try {
      await waitForRunTerminal({ runId, scope, timeoutMs: WAIT_BOUND_MS, signal: closing.signal });
      if (closing.signal.aborted) return;
      const child = await readChildRun(scope, runId);
      if (!child?.done) return;
      ready.push({
        runId,
        packageId: child.packageId,
        status: child.status,
        payload: child.payload,
      });
      for (const listener of [...listeners]) listener();
    } catch (err) {
      logger.warn("run tree: reading a child run's end failed", {
        runId,
        parentRunId: run.id,
        error: getErrorMessage(err),
      });
    } finally {
      followed.delete(runId);
      changed();
    }
  };

  /** The tree's root: the run's own, or the run itself when it is one. */
  const treeRoot = async (): Promise<string> => {
    if (root !== undefined) return root;
    const [row] = await db
      .select({ rootRunId: runs.rootRunId })
      .from(runs)
      .where(and(eq(runs.id, run.id), eq(runs.orgId, run.orgId)))
      .limit(1);
    root = row?.rootRunId ?? run.id;
    return root;
  };

  const living = async (): Promise<LivingRun[]> => {
    if (!launched) return [];
    // Every descendant shares the tree's root: one indexed read, walked from this run.
    const members = await db
      .select({
        id: runs.id,
        originRunId: runs.originRunId,
        packageId: runs.packageId,
        status: runs.status,
      })
      .from(runs)
      .where(and(eq(runs.orgId, run.orgId), eq(runs.rootRunId, await treeRoot())));
    const childrenOf = new Map<string, typeof members>();
    for (const member of members) {
      if (!member.originRunId) continue;
      const siblings = childrenOf.get(member.originRunId) ?? [];
      siblings.push(member);
      childrenOf.set(member.originRunId, siblings);
    }
    const alive: LivingRun[] = [];
    const frontier = [run.id];
    for (let id = frontier.pop(); id !== undefined; id = frontier.pop()) {
      for (const child of childrenOf.get(id) ?? []) {
        if (ACTIVE_RUN_STATUSES.has(child.status)) {
          alive.push({ runId: child.id, packageId: child.packageId });
        }
        frontier.push(child.id);
      }
    }
    return alive;
  };

  /**
   * Resolves on the next change past `seen`, when `signal` aborts, or when one of `others` (living
   * descendants no follow watches) ends.
   */
  const untilChange = (seen: number, signal: AbortSignal, others: LivingRun[]): Promise<void> =>
    new Promise<void>((resolve) => {
      const stop = new AbortController();
      const done = (): void => {
        if (stop.signal.aborted) return;
        stop.abort();
        wakers.delete(done);
        resolve();
      };
      if (version !== seen) return done();
      wakers.add(done);
      const waitSignal = AbortSignal.any([signal, closing.signal, stop.signal]);
      if (waitSignal.aborted) return done();
      waitSignal.addEventListener("abort", done, { once: true });
      for (const other of others) {
        void waitForRunTerminal({
          runId: other.runId,
          scope,
          timeoutMs: WAIT_BOUND_MS,
          signal: waitSignal,
        }).then(done, done);
      }
    });

  return {
    onEnd(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    take: () => ready.splice(0),
    living,
    async next(signal) {
      for (;;) {
        if (ready.length > 0) return ready.splice(0);
        if (signal.aborted || closing.signal.aborted) return null;
        const seen = version;
        const alive = await living();
        if (ready.length > 0) continue;
        if (alive.length === 0 && followed.size === 0) return null;
        // Waiting on other runs: the run's slot serves them meanwhile.
        await seat.whileWaiting(() =>
          untilChange(
            seen,
            signal,
            alive.filter((descendant) => !followed.has(descendant.runId)),
          ),
        );
      }
    },
    launched() {
      launched = true;
    },
    follow(runId) {
      if (closing.signal.aborted || told.has(runId)) return;
      launched = true;
      told.add(runId);
      followed.add(runId);
      void observe(runId);
    },
    close() {
      closing.abort();
      listeners.clear();
    },
  };
}
