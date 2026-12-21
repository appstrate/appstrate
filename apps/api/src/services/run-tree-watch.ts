// SPDX-License-Identifier: Apache-2.0

/**
 * What a hosted run's loop knows of the runs it launched with `start_run`: the runner's
 * {@link ChildRunPort}, held for the loop's lifetime (`run-launcher/in-process.ts`).
 *
 * A child is one entry, from before its launch: launching (no run id), followed (its end is
 * awaited, then read), ended (the end is ready), and gone once told, returned by its `start_run` or
 * `cancel_run` call, or never launched. An end is observed as a waiting `start_run` call observes
 * one, with `waitForRunTerminal`. Deeper descendants are read from the tree's rows, wherever they
 * run.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { computeBackoffDelayMs } from "@appstrate/afps-shared/backoff";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ChildRunEnd, ChildRunPort, OpenRun } from "@appstrate/runner-pi";
import { logger } from "../lib/logger.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { untilAborted } from "./credential-proxy/mcp-over-proxy.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { readChildRun } from "./run-tree-tools.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";

/** The longest a single wait is armed (`setTimeout`'s ceiling): the watch's close ends it first. */
const WAIT_BOUND_MS = 2 ** 31 - 1;

/** A failed read is tried again for some 15 s, then its failure is told. */
const READ_MAX_ATTEMPTS = 6;
const READ_BACKOFF = { baseMs: 500, capMs: 8_000 };

export interface ChildLaunch {
  launched(runId: string): void;
  /** Unless the call `returned` the child's end, the run is told when it comes. */
  settle(returned: boolean): void;
}

export interface RunTreeWatch extends ChildRunPort {
  /** A child is about to be launched: open from now until its launch fails or its end is told. */
  launch(): ChildLaunch;
  /**
   * Runs `close`, the cancel of a run, whose return tells the loop of the end it caused: a child
   * it closed is open no more, and its end is no notice. Resolves what `close` does.
   */
  cancel(runId: string, close: () => Promise<boolean>): Promise<boolean>;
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
  // The cancels under way: whether they caused the end of their run is not known yet.
  const cancels = new Set<{ runId: string }>();
  const listeners = new Set<() => void>();
  // A waiter takes it before its read: a change during the read is one it already waits for.
  let nextChange = Promise.withResolvers<void>();
  let root: string | undefined;
  // A run that launches nothing reads no tree.
  let launchedAny = false;

  const changed = (): void => {
    nextChange.resolve();
    nextChange = Promise.withResolvers<void>();
  };

  const endReady = (): void => {
    for (const listener of [...listeners]) listener();
    changed();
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
      const { packageId, name, status, payload } = child;
      return { runId, packageId, name, status, payload };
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
      const payload = { id: runId, done: true, error };
      return { runId, packageId: null, name: null, status: null, payload };
    });
    if (!end || closing.signal.aborted) return;
    child.end = end;
    endReady();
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

  const ends = (): ChildRunEnd[] => {
    const cancelling = new Set([...cancels].map(({ runId }) => runId));
    return [...children].flatMap(({ end }) => (end && !cancelling.has(end.runId) ? [end] : []));
  };

  /** Resolves on `change`, when `signal` aborts, or when one of `others` ends. */
  const untilChange = async (
    change: Promise<void>,
    signal: AbortSignal,
    others: TreeMember[],
  ): Promise<void> => {
    const over = new AbortController();
    const waitSignal = AbortSignal.any([signal, over.signal]);
    const ended = others.map(({ runId }) =>
      waitForRunTerminal({ runId, scope, timeoutMs: WAIT_BOUND_MS, signal: waitSignal }),
    );
    await untilAborted(Promise.race([change, ...ended]), signal).catch(() => {});
    over.abort();
  };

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
            const change = nextChange.promise;
            const { open, others } = await readOpen();
            if (ends().length > 0 || open.length === 0) return;
            await untilChange(change, stop, others);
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
    async cancel(runId, close) {
      const cancelling = { runId };
      cancels.add(cancelling);
      let closed = false;
      try {
        closed = await close();
      } finally {
        cancels.delete(cancelling);
        if (closed) {
          known.add(runId);
          for (const child of children) if (child.runId === runId) children.delete(child);
        }
        // An end held back meanwhile is told, unless this cancel caused it.
        endReady();
      }
      return closed;
    },
    close() {
      closing.abort();
      listeners.clear();
    },
  };
}
