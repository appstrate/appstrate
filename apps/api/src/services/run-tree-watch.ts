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
 *
 * A parent that waits (`next`) is alerted at most once about a followed child that still runs: when
 * it has gone silent, or when its own time is nearly over. The children are looked at then only.
 */

import { inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { ACTIVE_RUN_STATUSES } from "@appstrate/db/run-status";
import { computeBackoffDelayMs } from "@appstrate/afps-shared/backoff";
import { getErrorMessage } from "@appstrate/core/errors";
import { withLaunchWarnings } from "@appstrate/core/start-run-client";
import {
  untilAborted,
  type ChildRunAlert,
  type ChildRunEnd,
  type ChildRunNews,
  type ChildRunPort,
  type OpenRun,
} from "@appstrate/runner-pi";
import type { ResolutionFieldError } from "../lib/errors.ts";
import { failureMessage } from "../lib/db-helpers.ts";
import { logger } from "../lib/logger.ts";
import type { OrgScope } from "../lib/scope.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { childDeadlineAlertAt, descendantIds, onRunHosted, slotHeldSince } from "./run-tree.ts";
import { readChildProgress } from "./run-progress.ts";
import { readChildRun } from "./run-tree-tools.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";

/** The longest a single wait is armed (`setTimeout`'s ceiling): the watch's close ends it first. */
const WAIT_BOUND_MS = 2 ** 31 - 1;

/** A failed read of an end or of the tree is tried again for some 15 s, then its failure is told. */
const READ_MAX_ATTEMPTS = 6;
const READ_BACKOFF = { baseMs: 500, capMs: 8_000 };

/**
 * How long a running child may record nothing before its parent is alerted. A transcript grows only
 * once a message or a tool result is complete, so one long answer or one long command is a silence
 * too: a shorter limit would have the parent judge sound work, and it is alerted only once.
 */
const SILENCE_MS = 5 * 60_000;

/** A failed look is not tried again at once: the ends ready beside it are told first. */
const LOOK_RETRY_MS = 15_000;

export interface ChildLaunch {
  launched(child: { runId: string; spaceId: string; warnings: ResolutionFieldError[] }): void;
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
  /** What its launch warned of; absent on a child found by its row, its launch having failed. */
  warnings?: ResolutionFieldError[];
  end?: ChildRunEnd;
  /** When to look next whether it needs an alert: never before its loop, once alerted, or over. */
  lookAt: number;
}

interface TreeMember {
  runId: string;
  /** Its own: a run may launch a child in another space. */
  spaceId: string;
  packageId: string | null;
  alive: boolean;
  direct: boolean;
}

interface WatchOptions {
  /**
   * Injection seams for tests: a database read, the wait between two attempts, and the timer of a
   * waiting parent, which calls `ring` once in `ms`, unless what it returns is called first.
   */
  read?: <T>(query: () => Promise<T>) => Promise<T>;
  sleep?: (ms: number) => Promise<void>;
  alarm?: (ms: number, ring: () => void) => () => void;
}

const systemAlarm: NonNullable<WatchOptions["alarm"]> = (ms, ring) => {
  const timer = setTimeout(ring, ms);
  return () => clearTimeout(timer);
};

export function watchRunTree(
  run: { id: string } & OrgScope,
  seat: Pick<RunSeat, "whileWaiting">,
  { read = (query) => query(), sleep = Bun.sleep, alarm = systemAlarm }: WatchOptions = {},
): RunTreeWatch {
  const { orgId } = run;
  const closing = new AbortController();
  const children = new Set<Child>();
  // Every child run ever seen: one told or returned is not followed again.
  const known = new Set<string>();
  // The cancels under way: whether they caused the end of their run is not known yet.
  const cancels = new Set<{ runId: string }>();
  const listeners = new Set<() => void>();
  // A waiter takes it before its read: a change during the read is one it already waits for.
  let nextChange = Promise.withResolvers<void>();
  // A run that launches nothing reads no tree.
  let launchedAny = false;

  const changed = (): void => {
    nextChange.resolve();
    nextChange = Promise.withResolvers<void>();
  };

  const endsReady = (): void => {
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

  const readEnd = async (runId: string, spaceId: string): Promise<ChildRunEnd | null> => {
    const scope = { orgId, spaceId };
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

  /** When a child quiet since `quietSince` needs an alert. */
  const alertDueAt = (runId: string, quietSince: number): number =>
    Math.min(quietSince + SILENCE_MS, childDeadlineAlertAt(runId, run.id) ?? Infinity);

  /** The alert a followed child needs now; without one, says when to look again. */
  const look = async (child: Child): Promise<ChildRunAlert | undefined> => {
    const runId = child.runId!;
    const lookAgain = (at: number): undefined => {
      if (!child.end) child.lookAt = at;
    };
    try {
      const progress = await read(() => readChildProgress({ orgId }, runId));
      const now = Date.now();
      const [self, ...below] = progress?.runs ?? [];
      // Its end is on its way.
      if (self?.status !== "running") return lookAgain(now + SILENCE_MS);
      const living = below.filter(({ status }) => ACTIVE_RUN_STATUSES.has(status));
      const heldSince = slotHeldSince(runId);
      // Waiting for its own children, its own to watch, or for its slot, a run records nothing.
      const waits = living.length > 0 || heldSince === undefined;
      const quietSince = waits
        ? now
        : Math.max(heldSince, Date.parse(self.last_activity_at ?? "") || 0);
      const dueAt = alertDueAt(runId, quietSince);
      if (now < dueAt) return lookAgain(dueAt);
      const late = now >= (childDeadlineAlertAt(runId, run.id) ?? Infinity);
      return {
        runId,
        packageId: self.packageId,
        name: self.agent_name,
        status: self.status,
        reason: late ? "deadline" : "silent",
        seconds: late ? (self.remaining_seconds ?? 0) : (now - quietSince) / 1000,
        progress: [self, ...living],
      };
    } catch (err) {
      logger.warn("run tree: reading where a child run stands failed", {
        runId,
        parentRunId: run.id,
        error: getErrorMessage(err),
      });
      return lookAgain(Date.now() + LOOK_RETRY_MS);
    }
  };

  const follow = async (child: Child, runId: string, spaceId: string): Promise<void> => {
    known.add(runId);
    const unhook = onRunHosted(runId, () => {
      child.lookAt = alertDueAt(runId, slotHeldSince(runId) ?? Date.now());
      changed();
    });
    const end = await readEnd(runId, spaceId).catch((err): ChildRunEnd => {
      const failure = failureMessage(err);
      const error = `The run ended, but its result could not be read: ${failure}`;
      logger.warn("run tree: reading a child run's end failed", {
        runId,
        parentRunId: run.id,
        error: failure,
      });
      const payload = { id: runId, done: true, error };
      return { runId, packageId: null, name: null, status: null, payload };
    });
    unhook();
    child.lookAt = Infinity;
    if (!end || closing.signal.aborted) return;
    const { warnings } = child;
    child.end = warnings ? { ...end, payload: withLaunchWarnings(end.payload, { warnings }) } : end;
    endsReady();
  };

  const descendants = async (): Promise<TreeMember[]> => {
    const members = await db
      .select({
        runId: runs.id,
        spaceId: runs.spaceId,
        originRunId: runs.originRunId,
        packageId: runs.packageId,
        status: runs.status,
      })
      .from(runs)
      .where(inArray(runs.id, descendantIds(orgId, run.id)));
    return members.map(({ runId, spaceId, originRunId, packageId, status }) => ({
      runId,
      spaceId,
      packageId,
      alive: ACTIVE_RUN_STATUSES.has(status),
      direct: originRunId === run.id,
    }));
  };

  /** The open runs: the children's entries, then the deeper descendants alive (`others`). */
  const readOpen = async (): Promise<{ open: OpenRun[]; others: TreeMember[] }> => {
    if (!launchedAny) return { open: [], others: [] };
    const tree = await retried(descendants);
    if (![...children].some((child) => child.runId === null)) {
      // A launch that failed after its run was created names no run: its child is found here.
      for (const { runId, spaceId, alive, direct } of tree) {
        if (!direct || !alive || known.has(runId)) continue;
        const child: Child = { runId, lookAt: Infinity };
        children.add(child);
        void follow(child, runId, spaceId);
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

  /** The children whose cancel is not under way: that one's return tells what became of it. */
  const tellable = (): Child[] => {
    const cancelling = new Set<string | null>([...cancels].map(({ runId }) => runId));
    return [...children].filter(({ runId }) => !cancelling.has(runId));
  };
  const ends = (): ChildRunEnd[] => tellable().flatMap(({ end }) => (end ? [end] : []));

  /** What is ready, each child that is due looked at now; `null` when nothing is. */
  const readNews = async (signal: AbortSignal): Promise<ChildRunNews | null> => {
    const due = tellable().filter(({ lookAt }) => lookAt <= Date.now());
    const looks = Promise.all(due.map(async (child) => [child, await look(child)] as const));
    const found = new Map<Child, ChildRunAlert | undefined>(
      await untilAborted(looks, signal).catch(() => []),
    );
    // Its end or its cancel may have come during the reads.
    const alerts = tellable().flatMap((child) => (!child.end && found.get(child)) || []);
    const news = { ends: ends(), alerts };
    return news.ends.length > 0 || alerts.length > 0 ? news : null;
  };

  /** Resolves on `change`, when `signal` aborts, when one of `others` ends or a child is due. */
  const untilChange = async (
    change: Promise<void>,
    signal: AbortSignal,
    others: TreeMember[],
  ): Promise<void> => {
    const over = new AbortController();
    const waitSignal = AbortSignal.any([signal, over.signal]);
    const ended = others.map(({ runId, spaceId }) =>
      waitForRunTerminal({
        runId,
        scope: { orgId, spaceId },
        timeoutMs: WAIT_BOUND_MS,
        signal: waitSignal,
      }),
    );
    const due = Promise.withResolvers<void>();
    const inMs = Math.min(...tellable().map(({ lookAt }) => lookAt)) - Date.now();
    const disarm =
      inMs === Infinity
        ? undefined
        : alarm(Math.min(Math.max(inMs, 0), WAIT_BOUND_MS), due.resolve);
    await untilAborted(Promise.race([change, due.promise, ...ended]), signal).catch(() => {});
    disarm?.();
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
      while (!stop.aborted) {
        // Read with the slot held: what the parent is told of a child is true as it is told.
        const news = await readNews(stop);
        if (stop.aborted) break;
        if (news) {
          const alerted = new Set<string | null>(news.alerts.map(({ runId }) => runId));
          for (const child of children) if (alerted.has(child.runId)) child.lookAt = Infinity;
          return news;
        }
        if ((await readOpen()).open.length === 0) break;
        // One wait for the whole batch of changes: the run's slot serves the others until an end
        // or an alert is ready, or nothing is left to wait for.
        await seat.whileWaiting(async () => {
          while (!stop.aborted) {
            const change = nextChange.promise;
            const { open, others } = await readOpen();
            if (open.length === 0 || (await readNews(stop))) return;
            await untilChange(change, stop, others);
          }
        }, stop);
      }
      return null;
    },
    launch() {
      launchedAny = true;
      const child: Child = { runId: null, lookAt: Infinity };
      let run: Parameters<ChildLaunch["launched"]>[0] | undefined;
      children.add(child);
      return {
        launched(created) {
          run = created;
          child.runId = created.runId;
          child.warnings = created.warnings;
          known.add(created.runId);
        },
        settle(returned) {
          if (!run || returned) children.delete(child);
          else if (!closing.signal.aborted) void follow(child, run.runId, run.spaceId);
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
        // An end held back meanwhile is told, unless this cancel closed the run.
        endsReady();
      }
      return closed;
    },
    close() {
      closing.abort();
      listeners.clear();
    },
  };
}
