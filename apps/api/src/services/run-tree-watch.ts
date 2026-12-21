// SPDX-License-Identifier: Apache-2.0

/**
 * What a hosted run's loop knows of the runs it launched with `start_run`: the runner's
 * {@link ChildRunPort}, held for the loop's lifetime (`run-launcher/in-process.ts`).
 *
 * A child is one entry, from before its launch: launching (no run id), followed (its end is
 * awaited, then read), ended (the end is ready), and gone once told, returned by its `start_run`
 * call, or never launched. An end is observed as a waiting `start_run` call observes one, with
 * `waitForRunTerminal`. Deeper descendants are read from the tree's rows, wherever they run.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { computeBackoffDelayMs } from "@appstrate/afps-shared/backoff";
import { getErrorMessage } from "@appstrate/core/errors";
import { RUN_RESULT_INLINE_MAX_BYTES } from "@appstrate/core/start-run-client";
import type { ChildRunEnd, ChildRunPort, OpenRun } from "@appstrate/runner-pi";
import { logger } from "../lib/logger.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { readChildRun } from "./run-tree-tools.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";

/** The longest a single wait is armed (`setTimeout`'s ceiling): the watch's close ends it first. */
const WAIT_BOUND_MS = 2 ** 31 - 1;

/** A failed read is tried again for some 15 s, then its failure is told. */
const READ_MAX_ATTEMPTS = 6;
const READ_BACKOFF = { baseMs: 500, capMs: 8_000 };

/** One `start_run` call's child, opened before its launch. */
export interface ChildLaunch {
  /** The launch created this run. */
  launched(runId: string): void;
  /** The call is over. Unless it `returned` the child's end, the run is told when it comes. */
  settle(returned: boolean): void;
}

export interface RunTreeWatch extends ChildRunPort {
  /** A child is about to be launched: open from now until its launch fails or its end is told. */
  launch(): ChildLaunch;
  /** Stops every wait. The loop has ended: nothing is told any more. */
  close(): void;
}

interface Child {
  runId: string | null;
  end?: ChildRunEnd;
}

interface TreeMember {
  runId: string;
  packageId: string | null;
  alive: boolean;
  direct: boolean;
}

interface WatchOptions {
  /** Injection seams for tests: a database read, and the wait between two attempts. */
  read?: <T>(query: () => Promise<T>) => Promise<T>;
  sleep?: (ms: number) => Promise<void>;
}

/** `payload` with its `error` cut at the limit its `result` already has. */
function boundError(payload: Record<string, unknown>): Record<string, unknown> {
  if (typeof payload.error !== "string") return payload;
  const bytes = new TextEncoder().encode(payload.error);
  if (bytes.length <= RUN_RESULT_INLINE_MAX_BYTES) return payload;
  const head = new TextDecoder().decode(bytes.slice(0, RUN_RESULT_INLINE_MAX_BYTES));
  return { ...payload, error: `${head}… (cut: ${bytes.length} bytes)` };
}

export function watchRunTree(
  run: { id: string } & SpaceScope,
  seat: Pick<RunSeat, "whileWaiting">,
  { read = (query) => query(), sleep = Bun.sleep }: WatchOptions = {},
): RunTreeWatch {
  const scope: SpaceScope = { orgId: run.orgId, spaceId: run.spaceId };
  const closing = new AbortController();
  const children = new Set<Child>();
  // Every child run ever seen: one told or returned is not followed again.
  const known = new Set<string>();
  const listeners = new Set<() => void>();
  const wakers = new Set<() => void>();
  // Bumped by every change a waiter could have missed between its read and its wait.
  let version = 0;
  let root: string | undefined;
  // A run that launches nothing reads no tree.
  let launchedAny = false;

  const changed = (): void => {
    version += 1;
    for (const wake of [...wakers]) wake();
  };

  const retried = async <T>(query: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read(query);
      } catch (err) {
        if (attempt >= READ_MAX_ATTEMPTS || closing.signal.aborted) throw err;
        await sleep(computeBackoffDelayMs(attempt, READ_BACKOFF));
        if (closing.signal.aborted) throw err;
      }
    }
  };

  const readEnd = async (runId: string): Promise<ChildRunEnd | null> => {
    for (;;) {
      await waitForRunTerminal({ runId, scope, timeoutMs: WAIT_BOUND_MS, signal: closing.signal });
      if (closing.signal.aborted) return null;
      const child = await retried(() => readChildRun(scope, runId));
      if (!child) throw new Error("the run no longer exists");
      if (!child.done) continue;
      const { packageId, status, payload } = child;
      return { runId, packageId, status, payload: boundError(payload) };
    }
  };

  const follow = async (child: Child, runId: string): Promise<void> => {
    known.add(runId);
    const end = await readEnd(runId).catch((err): ChildRunEnd => {
      const error = `The run ended, but its result could not be read: ${getErrorMessage(err)}`;
      logger.warn("run tree: reading a child run's end failed", {
        runId,
        parentRunId: run.id,
        error: getErrorMessage(err),
      });
      return { runId, packageId: null, status: null, payload: { id: runId, done: true, error } };
    });
    if (!end || closing.signal.aborted) return;
    child.end = end;
    for (const listener of [...listeners]) listener();
    changed();
  };

  /** The run's descendants. Every one shares the tree's root: one indexed read, walked from it. */
  const descendants = async (): Promise<TreeMember[]> => {
    if (root === undefined) {
      const [row] = await db
        .select({ rootRunId: runs.rootRunId })
        .from(runs)
        .where(and(eq(runs.id, run.id), eq(runs.orgId, run.orgId)))
        .limit(1);
      root = row?.rootRunId ?? run.id;
    }
    const members = await db
      .select({
        id: runs.id,
        originRunId: runs.originRunId,
        packageId: runs.packageId,
        status: runs.status,
      })
      .from(runs)
      .where(and(eq(runs.orgId, run.orgId), eq(runs.rootRunId, root)));
    const childrenOf = Map.groupBy(members, (member) => member.originRunId);
    const found: TreeMember[] = [];
    const frontier = [run.id];
    for (let id = frontier.pop(); id !== undefined; id = frontier.pop()) {
      for (const member of childrenOf.get(id) ?? []) {
        found.push({
          runId: member.id,
          packageId: member.packageId,
          alive: ACTIVE_RUN_STATUSES.has(member.status),
          direct: id === run.id,
        });
        frontier.push(member.id);
      }
    }
    return found;
  };

  /** The open runs: the children's entries, then the deeper descendants alive (`others`). */
  const readOpen = async (): Promise<{ open: OpenRun[]; others: TreeMember[] }> => {
    if (!launchedAny) return { open: [], others: [] };
    const tree = await retried(descendants);
    if (![...children].some((child) => child.runId === null)) {
      // A launch that failed after its run was created names no run: its child is found here.
      for (const { runId, alive, direct } of tree) {
        if (!direct || !alive || known.has(runId)) continue;
        const child: Child = { runId };
        children.add(child);
        void follow(child, runId);
      }
    }
    const packageOf = new Map(tree.map((member) => [member.runId, member.packageId]));
    const others = tree.filter((member) => member.alive && !member.direct);
    return {
      open: [...children, ...others].map(({ runId }) => ({
        runId,
        packageId: (runId !== null && packageOf.get(runId)) || null,
      })),
      others,
    };
  };

  const ends = (): ChildRunEnd[] => [...children].flatMap(({ end }) => (end ? [end] : []));

  /** Resolves on the next change past `seen`, when `signal` aborts, or when one of `others` ends. */
  const untilChange = (seen: number, signal: AbortSignal, others: TreeMember[]): Promise<void> =>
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
      const waitSignal = AbortSignal.any([signal, stop.signal]);
      if (waitSignal.aborted) return done();
      waitSignal.addEventListener("abort", done, { once: true });
      for (const { runId } of others) {
        void waitForRunTerminal({
          runId,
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
    ends,
    told(delivered) {
      for (const child of children) {
        if (child.end && delivered.includes(child.end)) children.delete(child);
      }
    },
    open: async () => (await readOpen()).open,
    async next(signal) {
      const stop = AbortSignal.any([signal, closing.signal]);
      if (stop.aborted) return null;
      if (ends().length === 0) {
        if ((await readOpen()).open.length === 0) return null;
        // One wait for the whole batch of changes: the run's slot serves the others until an end
        // is ready or nothing is left to wait for.
        await seat.whileWaiting(async () => {
          while (!stop.aborted) {
            const seen = version;
            const { open, others } = await readOpen();
            if (ends().length > 0 || open.length === 0) return;
            await untilChange(seen, stop, others);
          }
        }, stop);
      }
      const ready = ends();
      return stop.aborted || ready.length === 0 ? null : ready;
    },
    launch() {
      launchedAny = true;
      const child: Child = { runId: null };
      children.add(child);
      return {
        launched(runId) {
          child.runId = runId;
          known.add(runId);
        },
        settle(returned) {
          if (child.runId === null || returned) children.delete(child);
          else if (!closing.signal.aborted) void follow(child, child.runId);
          changed();
        },
      };
    },
    close() {
      closing.abort();
      listeners.clear();
    },
  };
}
