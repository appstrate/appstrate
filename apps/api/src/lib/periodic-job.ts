// SPDX-License-Identifier: Apache-2.0

/**
 * The periodic jobs of the API process: boot starts them (`lib/boot.ts`), and
 * the ones started are the list shutdown stops (`lib/shutdown.ts`).
 *
 * A process never runs two passes of one job at once, a pass that throws is
 * logged and the next one still comes, and no timer keeps the process alive.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import { createQueue } from "../infra/queue/index.ts";
import { bounded } from "./bounded.ts";
import { logger } from "./logger.ts";

interface JobBase {
  /** Unique in the process. A {@link ClusterJob}'s queue in Redis: never rename one. */
  readonly name: string;
  /**
   * One pass. `stop` is aborted when shutdown starts, which waits for the pass inside its one
   * window: a pass ends early where that loses nothing.
   */
  run(stop: AbortSignal): Promise<unknown>;
}

/** Each occurrence runs in one process of the deployment: the queue hands it out. */
interface ClusterJob extends JobBase {
  /** UTC. */
  readonly cron: string;
  /** Redis keeps the schedule under this id: a renamed one leaves the old firing for ever. */
  readonly schedulerId: string;
}

/** Every process runs its own passes, each `everyMs` after the end of the previous one. */
interface ProcessJob extends JobBase {
  readonly everyMs: number;
  /** `true`: a first pass at start, in the background. `false`: the first one waits `everyMs`. */
  readonly runAtStart: boolean;
}

export type PeriodicJob = ClusterJob | ProcessJob;

interface StartedJob {
  readonly stop: AbortController;
  /** Ends the schedule, and resolves once the pass in flight has ended. */
  end(waitMs: number): Promise<void>;
}

const started = new Map<string, StartedJob>();

/** Idempotent: a job of this name already started is left alone. */
export async function startPeriodicJob(job: PeriodicJob): Promise<void> {
  if (started.has(job.name)) return;
  const entry: StartedJob = { stop: new AbortController(), end: async () => {} };
  started.set(job.name, entry);
  const stop = entry.stop.signal;

  if ("cron" in job) {
    const queue = await createQueue<Record<string, never>>(job.name);
    entry.end = (waitMs) => queue.shutdown(waitMs);
    queue.process(() => runPass(job, stop), { concurrency: 1 });
    await queue.upsertScheduler(
      job.schedulerId,
      { pattern: job.cron, tz: "UTC" },
      { name: job.name, data: {} },
    );
    logger.info("Periodic job started", { job: job.name, cron: job.cron });
  } else {
    entry.end = startLoop(job, stop);
    logger.info("Periodic job started", { job: job.name, everyMs: job.everyMs });
  }
}

/** Never throws: no job is retried, so a failed state in the queue would tell nobody anything. */
async function runPass(job: PeriodicJob, stop: AbortSignal): Promise<void> {
  // A queue still hands out what it holds while it shuts down.
  if (stop.aborted) return;
  try {
    await job.run(stop);
  } catch (err) {
    logger.error("Periodic job pass failed", { job: job.name, error: getErrorMessage(err) });
  }
}

function startLoop(job: ProcessJob, stop: AbortSignal): StartedJob["end"] {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass = Promise.resolve();
  const arm = (): void => {
    timer = setTimeout(() => {
      pass = tick();
    }, job.everyMs);
    timer.unref();
  };
  const tick = async (): Promise<void> => {
    await runPass(job, stop);
    if (!stop.aborted) arm();
  };
  if (job.runAtStart) pass = tick();
  else arm();
  return () => {
    clearTimeout(timer);
    return pass;
  };
}

/**
 * Stops every started job. All of them are told before this returns: no new pass
 * starts, and the ones in flight see their `stop` aborted. The promise is the
 * wait for those passes, together, at most `waitMs`. Never throws.
 */
export async function stopPeriodicJobs(waitMs: number): Promise<void> {
  const stopping = [...started];
  started.clear();
  await Promise.all(
    stopping.map(async ([job, { stop, end }]) => {
      stop.abort();
      try {
        if ((await bounded(end(waitMs), waitMs)) === "timeout") {
          logger.warn("Periodic job did not stop in time", { job, waitMs });
        }
      } catch (err) {
        logger.warn("Could not stop periodic job", { job, error: getErrorMessage(err) });
      }
    }),
  );
}
