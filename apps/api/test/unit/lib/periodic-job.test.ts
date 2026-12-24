// SPDX-License-Identifier: Apache-2.0

/** The one mechanism behind the API's periodic jobs: its start, its passes and its stop. */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { _resetCacheForTesting } from "@appstrate/env";
import { LocalQueue } from "../../../src/infra/queue/local-queue.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  startPeriodicJob,
  stopPeriodicJobs,
  type PeriodicJob,
} from "../../../src/lib/periodic-job.ts";
import { connectionCallsRetentionJob } from "../../../src/services/connection-calls-retention.ts";
import { notificationsRetentionJob } from "../../../src/services/notifications-retention.ts";
import { credentialRefreshJob } from "../../../src/services/credential-refresh-sweep.ts";
import { inlineCompactionJob } from "../../../src/services/inline-compaction.ts";
import { pairingCleanupJob } from "../../../src/services/model-providers/pairing-cleanup-worker.ts";
import { personalSpaceSweeperJob } from "../../../src/services/personal-space-sweeper.ts";

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(1);
  }
}

/** Counts the passes running at once while `run` does its work. */
function observed(work: (pass: number, stop: AbortSignal) => Promise<void> = async () => {}) {
  const seen = { passes: 0, running: 0, mostAtOnce: 0 };
  const run = async (stop: AbortSignal): Promise<void> => {
    const pass = ++seen.passes;
    seen.mostAtOnce = Math.max(seen.mostAtOnce, ++seen.running);
    try {
      await work(pass, stop);
    } finally {
      seen.running--;
    }
  };
  return { seen, run };
}

const untilAborted = (stop: AbortSignal) =>
  new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));

/** The error lines logged while `body` runs. */
async function failuresLogged(body: () => Promise<void>): Promise<unknown[]> {
  const error = spyOn(logger, "error").mockImplementation(() => {});
  try {
    await body();
    return error.mock.calls;
  } finally {
    error.mockRestore();
  }
}

afterEach(() => stopPeriodicJobs(0));

describe("a job every process runs", () => {
  const every = (run: PeriodicJob["run"], runAtStart = true): PeriodicJob => ({
    name: "test-loop",
    everyMs: 5,
    runAtStart,
    run,
  });

  it("runs at start, then again and again, never two passes at once", async () => {
    const { seen, run } = observed(() => Bun.sleep(15));
    await startPeriodicJob(every(run));
    expect(seen.passes).toBe(1);
    await waitFor(() => seen.passes >= 3);
    expect(seen.mostAtOnce).toBe(1);
  });

  it("waits one interval first when it does not run at start", async () => {
    const { seen, run } = observed();
    await startPeriodicJob(every(run, false));
    expect(seen.passes).toBe(0);
    await waitFor(() => seen.passes >= 1);
  });

  it("logs a pass that throws and keeps going", async () => {
    const { seen, run } = observed(async (pass) => {
      if (pass === 1) throw new Error("boom");
    });
    const logged = await failuresLogged(async () => {
      await startPeriodicJob(every(run));
      await waitFor(() => seen.passes >= 3);
    });
    expect(logged).toEqual([["Periodic job pass failed", { job: "test-loop", error: "boom" }]]);
  });

  it("starts once however often it is asked to", async () => {
    const { seen, run } = observed(() => Bun.sleep(1_000));
    await Promise.all([startPeriodicJob(every(run)), startPeriodicJob(every(run))]);
    expect(seen.passes).toBe(1);
  });

  it("aborts the pass in flight at stop, waits for it and starts no other", async () => {
    let ended = false;
    const { seen, run } = observed(async (_pass, stop) => {
      await untilAborted(stop);
      await Bun.sleep(20);
      ended = true;
    });
    await startPeriodicJob(every(run));
    await stopPeriodicJobs(3_000);
    expect(ended).toBe(true);
    await Bun.sleep(30);
    expect(seen.passes).toBe(1);
  });

  it("gives up on a pass that never ends, once its wait is spent", async () => {
    await startPeriodicJob(every(() => new Promise(() => {})));
    const startedAt = Date.now();
    await stopPeriodicJobs(50);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("tells every job to stop at once, before any wait", async () => {
    const stops: AbortSignal[] = [];
    const run = async (stop: AbortSignal) => {
      stops.push(stop);
      await untilAborted(stop);
      await Bun.sleep(20);
    };
    await startPeriodicJob({ ...every(run), name: "test-one" });
    await startPeriodicJob({ ...every(run), name: "test-two" });
    const passes = stopPeriodicJobs(3_000);
    expect(stops.map((stop) => stop.aborted)).toEqual([true, true]);
    await passes;
  });
});

describe("a job the queue hands to one process", () => {
  let previousRedisUrl: string | undefined;
  const upsert = spyOn(LocalQueue.prototype, "upsertScheduler");
  /** The queue of the job last started. */
  const queue = () => upsert.mock.contexts.at(-1) as unknown as LocalQueue<unknown>;
  const daily = (run: PeriodicJob["run"]): PeriodicJob => ({
    name: "test-cron",
    schedulerId: "test-cron-daily",
    cron: "0 3 * * *",
    run,
  });

  afterAll(() => upsert.mockRestore());

  beforeEach(() => {
    previousRedisUrl = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    _resetCacheForTesting();
    upsert.mockClear();
  });

  afterEach(() => {
    if (previousRedisUrl !== undefined) process.env.REDIS_URL = previousRedisUrl;
    _resetCacheForTesting();
  });

  it("registers its schedule once, with no data, and reads none from an older entry", async () => {
    const received: unknown[][] = [];
    const job = daily(async (...args) => {
      received.push(args);
    });
    await startPeriodicJob(job);
    await startPeriodicJob(job);
    expect(upsert.mock.calls).toEqual([
      ["test-cron-daily", { pattern: "0 3 * * *", tz: "UTC" }, { name: "test-cron", data: {} }],
    ]);

    await queue().add("older-name", { retentionDays: 1 });
    expect(received).toEqual([[expect.any(AbortSignal)]]);
  });

  it("runs one pass at a time, and the next one after a pass that throws, logged once", async () => {
    const { seen, run } = observed(async (pass) => {
      await Bun.sleep(10);
      if (pass === 1) throw new Error("boom");
    });
    const logged = await failuresLogged(async () => {
      await startPeriodicJob(daily(run));
      await Promise.all([1, 2, 3].map(() => queue().add("test-cron", {})));
      await waitFor(() => seen.passes === 3 && seen.running === 0);
    });
    expect(seen.mostAtOnce).toBe(1);
    expect(logged).toEqual([["Periodic job pass failed", { job: "test-cron", error: "boom" }]]);
  });

  it("aborts the pass in flight at stop, waits for it and drops the ones still queued", async () => {
    const { seen, run } = observed((_pass, stop) => untilAborted(stop));
    await startPeriodicJob(daily(run));
    await Promise.all([1, 2].map(() => queue().add("test-cron", {})));
    await stopPeriodicJobs(3_000);
    expect(seen).toEqual({ passes: 1, running: 0, mostAtOnce: 1 });
  });

  // Redis holds these entries for every deployed instance: a renamed one keeps firing for ever.
  it("keeps the names and schedules Redis already holds", () => {
    const jobs = [
      inlineCompactionJob,
      connectionCallsRetentionJob,
      notificationsRetentionJob,
      personalSpaceSweeperJob,
      credentialRefreshJob,
      pairingCleanupJob,
    ];
    expect(jobs.map((job) => "cron" in job && [job.name, job.schedulerId, job.cron])).toEqual([
      ["inline-compaction", "inline-compaction-daily", "0 3 * * *"],
      ["connection-calls-retention", "connection-calls-retention-daily", "37 3 * * *"],
      ["notifications-retention", "notifications-retention-daily", "23 4 * * *"],
      ["personal-space-sweeper", "personal-space-sweeper-hourly", "17 * * * *"],
      ["credential-refresh-scan", "credential-refresh-scan", "43 * * * *"],
      ["oauth-model-pairing-cleanup", "oauth-model-pairing-cleanup", "*/15 * * * *"],
    ]);
  });
});
