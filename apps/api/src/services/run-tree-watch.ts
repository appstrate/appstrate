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
 * A followed child is alerted about at most once while it runs: when it has gone silent, or when
 * its own time is nearly over. One timer per watch, armed for the next moment either can be true.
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
  type ChildRunPort,
  type OpenRun,
} from "@appstrate/runner-pi";
import type { ResolutionFieldError } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { waitForRunTerminal } from "./run-wait.ts";
import { childDeadlineAlertAt, descendantIds, hostedSince, onRunHosted } from "./run-tree.ts";
import { readChildProgress } from "./run-progress.ts";
import { readChildRun } from "./run-tree-tools.ts";
import type { RunSeat } from "./run-loop/run-gate.ts";

/** The longest a single wait is armed (`setTimeout`'s ceiling): the watch's close ends it first. */
const WAIT_BOUND_MS = 2 ** 31 - 1;

/** A failed read is tried again for some 15 s, then its failure is told. */
const READ_MAX_ATTEMPTS = 6;
const READ_BACKOFF = { baseMs: 500, capMs: 8_000 };

/**
 * How long a running child may record nothing before its parent is alerted. A transcript grows only
 * once a message or a tool result is complete, so one long answer or one long command is a silence
 * too: a shorter limit would have the parent judge sound work, and it is alerted only once.
 */
const SILENCE_MS = 5 * 60_000;

export interface ChildLaunch {
  launched(runId: string, warnings: ResolutionFieldError[]): void;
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
  /** When to look next whether it needs an alert; absent while it waits for its slot. */
  lookAt?: number;
  /** Its one alert, `told` once the model received it. */
  alert?: { news: ChildRunAlert; told: boolean };
}

interface TreeMember {
  runId: string;
  packageId: string | null;
  alive: boolean;
  direct: boolean;
}

interface WatchOptions {
  /**
   * Injection seams for tests: a database read, the wait between two attempts, and the timer that
   * calls `ring` once in `ms`, unless what it returns is called first.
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
  run: { id: string } & SpaceScope,
  seat: Pick<RunSeat, "whileWaiting">,
  { read = (query) => query(), sleep = Bun.sleep, alarm = systemAlarm }: WatchOptions = {},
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
  // A run that launches nothing reads no tree.
  let launchedAny = false;

  const changed = (): void => {
    nextChange.resolve();
    nextChange = Promise.withResolvers<void>();
  };

  const newsReady = (): void => {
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

  let disarm = (): void => {};
  const arm = (): void => {
    disarm();
    const next = Math.min(...[...children].map(({ lookAt }) => lookAt ?? Infinity));
    if (closing.signal.aborted || next === Infinity) return;
    disarm = alarm(Math.min(Math.max(next - Date.now(), 0), WAIT_BOUND_MS), () => {
      const due = [...children].filter(
        ({ lookAt }) => lookAt !== undefined && lookAt <= Date.now(),
      );
      for (const child of due) {
        child.lookAt = undefined;
        void look(child, child.runId!);
      }
      arm();
    });
  };

  /** Alerts about a followed child that needs it, or says when to look again. */
  const look = async (child: Child, runId: string): Promise<void> => {
    const deadlineAlertAt = childDeadlineAlertAt(runId, run.id) ?? Infinity;
    const nextLook = await retried(() => readChildProgress(scope, runId))
      .then((progress) => {
        // Its end, its cancel or the watch's close came first: there is nothing to say of it.
        if (closing.signal.aborted || child.end || !children.has(child)) return undefined;
        const now = Date.now();
        const [self, ...below] = progress?.runs ?? [];
        // Its end is on its way, or its start.
        if (self?.status !== "running") return now + SILENCE_MS;
        const living = below.filter(({ status }) => ACTIVE_RUN_STATUSES.has(status));
        // The end of a run it waited for counts: it is told of it a moment later.
        const quietSince = Math.max(
          hostedSince(runId) ?? now,
          ...[self.last_activity_at, ...below.map((ended) => ended.completed_at)].map((at) =>
            at ? Date.parse(at) : 0,
          ),
        );
        const late = now >= deadlineAlertAt;
        // A run that waits for its own children records nothing: they are its own to watch.
        if (!late && living.length > 0) return Math.min(now + SILENCE_MS, deadlineAlertAt);
        if (!late && now < quietSince + SILENCE_MS) {
          return Math.min(quietSince + SILENCE_MS, deadlineAlertAt);
        }
        const news: ChildRunAlert = {
          runId,
          packageId: self.packageId,
          name: self.agent_name,
          status: self.status,
          reason: late ? "deadline" : "silent",
          seconds: late ? (self.remaining_seconds ?? 0) : (now - quietSince) / 1000,
          progress: [self, ...living],
        };
        child.alert = { news, told: false };
        newsReady();
        return undefined;
      })
      .catch((err) => {
        logger.warn("run tree: reading where a child run stands failed", {
          runId,
          parentRunId: run.id,
          error: getErrorMessage(err),
        });
        return Date.now() + SILENCE_MS;
      });
    child.lookAt = nextLook;
    arm();
  };

  const follow = async (child: Child, runId: string): Promise<void> => {
    known.add(runId);
    const unhook = onRunHosted(runId, () => {
      child.lookAt = Math.min(
        (hostedSince(runId) ?? Date.now()) + SILENCE_MS,
        childDeadlineAlertAt(runId, run.id) ?? Infinity,
      );
      arm();
    });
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
    unhook();
    child.lookAt = undefined;
    if (!end || closing.signal.aborted) return;
    const { warnings } = child;
    child.end = warnings ? { ...end, payload: withLaunchWarnings(end.payload, { warnings }) } : end;
    newsReady();
  };

  const descendants = async (): Promise<TreeMember[]> => {
    const members = await db
      .select({
        runId: runs.id,
        originRunId: runs.originRunId,
        packageId: runs.packageId,
        status: runs.status,
      })
      .from(runs)
      .where(inArray(runs.id, descendantIds(run.orgId, run.id)));
    return members.map(({ runId, originRunId, packageId, status }) => ({
      runId,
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

  /** The children whose cancel is not under way: that one's return tells what became of it. */
  const tellable = (): Child[] => {
    const cancelling = new Set<string | null>([...cancels].map(({ runId }) => runId));
    return [...children].filter(({ runId }) => !cancelling.has(runId));
  };
  const ends = (): ChildRunEnd[] => tellable().flatMap(({ end }) => (end ? [end] : []));
  const alerts = (): ChildRunAlert[] =>
    tellable().flatMap(({ end, alert }) => (alert && !alert.told && !end ? [alert.news] : []));
  const hasNews = (): boolean => ends().length > 0 || alerts().length > 0;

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
    onNews(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ends,
    told(delivered) {
      for (const child of children) {
        if (child.end && delivered.includes(child.end)) children.delete(child);
      }
    },
    alerts,
    alerted(delivered) {
      for (const { alert } of children) if (alert?.news === delivered) alert.told = true;
    },
    open: async () => (await readOpen()).open,
    async next(signal) {
      const stop = AbortSignal.any([signal, closing.signal]);
      if (stop.aborted) return null;
      if (!hasNews()) {
        if ((await readOpen()).open.length === 0) return null;
        // One wait for the whole batch of changes: the run's slot serves the others until an end
        // or an alert is ready, or nothing is left to wait for.
        await seat.whileWaiting(async () => {
          while (!stop.aborted) {
            const change = nextChange.promise;
            const { open, others } = await readOpen();
            if (hasNews() || open.length === 0) return;
            await untilChange(change, stop, others);
          }
        }, stop);
      }
      return stop.aborted || !hasNews() ? null : ends();
    },
    launch() {
      launchedAny = true;
      const child: Child = { runId: null };
      children.add(child);
      return {
        launched(runId, warnings) {
          child.runId = runId;
          child.warnings = warnings;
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
        // An end or an alert held back meanwhile is told, unless this cancel closed the run.
        newsReady();
      }
      return closed;
    },
    close() {
      closing.abort();
      disarm();
      listeners.clear();
    },
  };
}
