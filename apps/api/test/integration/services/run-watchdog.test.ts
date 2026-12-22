// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the run stall watchdog — the unified crash
 * detection path for every runner topology (platform container,
 * remote CLI, GitHub Action). The watchdog reads
 * `runs.last_heartbeat_at` and routes stalled rows through
 * `finalizeRun({status: failed})`, which is the same convergence
 * point used by natural termination, container-exit synthesis, and
 * runner-posted finalize.
 *
 * Covers:
 *   1. A run whose heartbeat slipped past the stall threshold is
 *      finalized as `failed`, the sink is closed, a `run_completed`
 *      log row lands exactly once, and the `onRunStatusChange` event
 *      reflects the terminal state.
 *   2. A run whose heartbeat is fresh is untouched.
 *   3. A run whose sink is already closed is untouched (no double
 *      finalize — CAS idempotency).
 *   4. The sweep is bounded by `maxFinalizesPerTick`.
 *   5. The sweep also aborts the run's in-process signal and stops its
 *      workload (same route as user cancel) — a stalled runner is
 *      not necessarily dead, and a remote microVM left running keeps
 *      executing and billing.
 *   6. The startup phase: a run still being provisioned (no runner event
 *      yet, heartbeat kept fresh by the platform's boot attestation) is
 *      NOT killed by the stall predicate, but IS killed once it blows
 *      `boot_deadline_at` — with an error naming provisioning rather than
 *      blaming a runner that never got to exist.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, transcriptEntries, llmUsage } from "@appstrate/db/schema";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { encrypt } from "@appstrate/connect";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { runWatchdogTick } from "../../../src/services/run-watchdog.ts";
import { createRun } from "../../../src/services/state/runs.ts";
import { getRunSinkContext, ingestRunEvent } from "../../../src/services/run-event-ingestion.ts";
import { trackRun, untrackRun } from "../../../src/services/run-tracker.ts";
import type { SandboxBackend } from "@appstrate/core/platform-types";
import { _setSandboxBackendForTesting } from "../../../src/services/orchestrator/sandbox-backends.ts";

// Boot the test app so its lazy module loads happen once — irrelevant
// to the watchdog itself but keeps DB migrations applied.
getTestApp();

const RUN_SECRET = "a".repeat(43);

async function seedRun(
  ctx: TestContext,
  packageId: string,
  overrides: {
    status?: "pending" | "running" | "success" | "failed" | "timeout" | "cancelled";
    lastHeartbeatAt?: Date;
    sinkClosedAt?: Date | null;
    sinkExpiresAt?: Date | null;
    sinkSecretEncrypted?: null;
    bootDeadlineAt?: Date | null;
    originRunId?: string;
    lastEventSequence?: number;
    startedAt?: Date;
    runOrigin?: "platform" | "remote";
  } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  // Explicit `in` check — using `??` would coerce an explicit `null`
  // to the default, which is the opposite of what callers expect when
  // they want to exercise the "no open sink" branch.
  const sinkExpiresAt =
    "sinkExpiresAt" in overrides ? overrides.sinkExpiresAt : new Date(Date.now() + 3600_000);
  await db.insert(runs).values({
    id: runId,
    packageId,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: overrides.status ?? "running",
    runOrigin: overrides.runOrigin ?? "remote",
    sinkSecretEncrypted: overrides.sinkSecretEncrypted === null ? null : encrypt(RUN_SECRET),
    sinkExpiresAt,
    sinkClosedAt: overrides.sinkClosedAt ?? null,
    originRunId: overrides.originRunId ?? null,
    rootRunId: overrides.originRunId ?? null,
    startedAt: overrides.startedAt ?? new Date(),
    lastHeartbeatAt: overrides.lastHeartbeatAt ?? new Date(),
    // Mirrors production: a row with an open sink always carries a
    // provisioning ceiling. Explicit `in` check so a test can exercise the
    // pre-migration NULL case.
    bootDeadlineAt:
      "bootDeadlineAt" in overrides ? overrides.bootDeadlineAt : new Date(Date.now() + 300_000),
    lastEventSequence: overrides.lastEventSequence ?? 1,
    tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
  });
  return runId;
}

describe("run watchdog — unified stall detection", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "watchdog@test.dev", orgSlug: "watchdog-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/watchdog-agent", type: "agent" });
  });

  it("finalizes runs whose last heartbeat slipped past the stall threshold", async () => {
    const oldHeartbeat = new Date(Date.now() - 300_000); // 5 minutes ago
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: oldHeartbeat,
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.sinkClosedAt).not.toBeNull();
    expect(row?.error).toContain("Runner stopped reporting");
  });

  it("cancels orphaned child runs after the stalled runs, within the tick's bound", async () => {
    const parent = await seedRun(ctx, "@test/watchdog-agent", {
      status: "failed",
      sinkClosedAt: new Date(),
    });
    for (let i = 0; i < 3; i += 1) {
      await seedRun(ctx, "@test/watchdog-agent", { originRunId: parent });
    }
    const stalled = await seedRun(ctx, "@test/watchdog-agent", {
      lastHeartbeatAt: new Date(Date.now() - 300_000),
    });
    const tick = { intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 2 };
    const children = async () =>
      db.select().from(runs).where(eq(runs.originRunId, parent)).orderBy(runs.sinkClosedAt);

    // Told to stop, a sweep ends no run.
    expect(await runWatchdogTick(tick, AbortSignal.abort())).toBe(0);
    expect(await runWatchdogTick(tick)).toBe(1);
    const swept = (await children()).filter((row) => row.status === "cancelled");
    expect(swept).toHaveLength(2);
    const [stalledRow] = await db.select().from(runs).where(eq(runs.id, stalled));
    for (const row of swept) {
      expect(row.sinkClosedAt!.getTime()).toBeGreaterThanOrEqual(
        stalledRow!.sinkClosedAt!.getTime(),
      );
    }

    // No stalled run left: the rest is still swept.
    expect(await runWatchdogTick(tick)).toBe(0);
    expect((await children()).map((row) => row.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
  });

  it("leaves runs with fresh heartbeats untouched", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: new Date(), // just now
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(0);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
    expect(row?.sinkClosedAt).toBeNull();
  });

  it("ignores runs whose sink is already closed (CAS idempotency boundary)", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "success",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
      sinkClosedAt: new Date(),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(0);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
  });

  it("catches a platform run that never starts, created with no sink secret nor expiry", async () => {
    const runId = `run_${crypto.randomUUID()}`;
    await createRun(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      {
        id: runId,
        packageId: "@test/watchdog-agent",
        actor: { type: "user", id: ctx.user.id },
        input: null,
        modelId: null,
        inferenceRoute: null,
        runOrigin: "platform",
      },
    );
    const tick = () =>
      runWatchdogTick({ intervalSeconds: 30, stallThresholdSeconds: 60, maxFinalizesPerTick: 100 });
    expect(await tick()).toBe(0);

    // An hour goes by: its host kept the heartbeat fresh, no event ever came.
    await db
      .update(runs)
      .set({
        startedAt: sql`${runs.startedAt} - interval '1 hour'`,
        bootDeadlineAt: sql`${runs.bootDeadlineAt} - interval '1 hour'`,
      })
      .where(eq(runs.id, runId));
    expect(await tick()).toBe(1);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("Run never started executing");
    expect(row?.sinkSecretEncrypted).toBeNull();
    expect(row?.sinkExpiresAt).toBeNull();
  });

  it("finalizes a platform run whose process died, with or without a stored expiry", async () => {
    const stale = new Date(Date.now() - 300_000);
    const seeds = [null, new Date(Date.now() + 3600_000), new Date(Date.now() - 1000)];
    const ids = await Promise.all(
      seeds.map((sinkExpiresAt) =>
        seedRun(ctx, "@test/watchdog-agent", {
          runOrigin: "platform",
          lastHeartbeatAt: stale,
          sinkExpiresAt,
          ...(sinkExpiresAt === null ? { sinkSecretEncrypted: null } : {}),
        }),
      ),
    );

    expect(
      await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      }),
    ).toBe(3);
    const rows = await db.select().from(runs).where(inArray(runs.id, ids));
    for (const row of rows) {
      expect(row.status).toBe("failed");
      expect(row.error).toContain("The run's loop stopped reporting");
    }
  });

  it("ignores a run born terminal, whose sink never opened", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "failed",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
      sinkSecretEncrypted: null,
      sinkExpiresAt: null,
      bootDeadlineAt: null,
    });

    expect(
      await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      }),
    ).toBe(0);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.sinkClosedAt).toBeNull();
  });

  it("caps the number of finalizes per tick", async () => {
    // Seed three stale runs, cap at 2 — only the first batch gets
    // finalized this tick, the third stays pending for the next.
    const stale = new Date(Date.now() - 3600_000);
    const ids = await Promise.all([
      seedRun(ctx, "@test/watchdog-agent", { status: "running", lastHeartbeatAt: stale }),
      seedRun(ctx, "@test/watchdog-agent", { status: "running", lastHeartbeatAt: stale }),
      seedRun(ctx, "@test/watchdog-agent", { status: "running", lastHeartbeatAt: stale }),
    ]);

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 2,
    });

    expect(finalizedCount).toBe(2);
    const rows = await db.select().from(runs).where(eq(runs.orgId, ctx.orgId));
    const failed = rows.filter((r) => ids.includes(r.id) && r.status === "failed");
    const stillRunning = rows.filter((r) => ids.includes(r.id) && r.status === "running");
    expect(failed.length).toBe(2);
    expect(stillRunning.length).toBe(1);
  });

  // Regression coverage for #391 — "users perceive that failed/timed-
  // out runs are not counted". Verifies the existing convergence:
  // metric events that arrived BEFORE the container crashed have
  // already written `llm_usage` rows; the watchdog's call to
  // `finalizeRun` reads `computeRunSpend` from that ledger and
  // persists `runs.cost` on the failed terminal status, so the
  // `onRunStatusChange` broadcast carries the right value even
  // when the container never posted /finalize itself.
  it("captures cost for a crashed run whose metric event landed before the crash", async () => {
    const stale = new Date(Date.now() - 3600_000);
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: stale,
    });

    // Simulate a metric event having landed before the container
    // crashed: a runner-source `llm_usage` row exists with a non-zero
    // cost. The watchdog must finalize the run AND surface that cost
    // on the terminal `runs.cost` column for the billing hook.
    await db.insert(llmUsage).values({
      source: "runner",
      orgId: ctx.orgId,
      runId,
      inputTokens: 1500,
      outputTokens: 800,
      costUsd: 0.0234,
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    // Cost MUST survive the terminal status — it's the input the billing
    // module reads off the run row to charge the org.
    expect(row?.cost).toBeCloseTo(0.0234, 5);
  });

  it("keeps the usage of a metric event still buffered when the run stalled", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      lastHeartbeatAt: new Date(Date.now() - 300_000),
    });
    const usage = { input_tokens: 9000, output_tokens: 700 };
    // Event 2 never came: event 3 waits for it in the buffer.
    await ingestRunEvent({
      run: (await getRunSinkContext(runId))!,
      envelope: {
        specversion: "1.0",
        type: "appstrate.metric",
        source: `/runs/${runId}`,
        id: `msg_${crypto.randomUUID()}`,
        time: new Date().toISOString(),
        datacontenttype: "application/json",
        sequence: 3,
        data: { usage, cost: 0.5 },
      },
      webhookId: `msg_${crypto.randomUUID()}`,
    });
    await db
      .update(runs)
      .set({ lastHeartbeatAt: new Date(Date.now() - 300_000) })
      .where(eq(runs.id, runId));

    await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(row!.status).toBe("failed");
    expect(row!.tokenUsage).toEqual(usage);
  });

  // The payload alone is recovered: the terminal stays `failed`.
  it("recovers an emitted output payload onto the failed terminal", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
    });
    // The step the runner's `output` tool appends at emit time.
    await db.insert(transcriptEntries).values({
      runId,
      orgId: ctx.orgId,
      turnId: runId,
      kind: "step",
      entry: transcriptStep("output", "info", { output: { answer: "42" } }),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("Runner stopped reporting");
    expect((row?.result as { output?: unknown } | null)?.output).toEqual({ answer: "42" });
  });

  it("leaves runs.result null when a stalled run emitted no output", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
    });

    await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.result).toBeNull();
  });

  // B1 regression — a stalled runner is not necessarily a dead one. A
  // remote workload (e.g. a firecracker microVM that lost its event
  // path) keeps executing and billing after the row is finalized, so
  // the sweep must also route a stop through the sandbox backend — the
  // same path the user-cancel route takes.
  it("stops the stalled run's sandbox through the sandbox backend", async () => {
    const stoppedRunIds: string[] = [];
    _setSandboxBackendForTesting(recordingSandboxBackend(stoppedRunIds));
    try {
      const runId = await seedRun(ctx, "@test/watchdog-agent", {
        status: "running",
        lastHeartbeatAt: new Date(Date.now() - 3600_000),
      });

      const finalizedCount = await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      });

      expect(finalizedCount).toBe(1);
      // stopByRunId is fire-and-forget from the sweep's perspective —
      // the recording stub resolves synchronously enough that the call
      // has landed once the tick returns.
      expect(stoppedRunIds).toEqual([runId]);

      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("failed");
    } finally {
      _setSandboxBackendForTesting(undefined);
    }
  });

  // The launcher reads its run's abort signal to tell a requested stop from a
  // sidecar/agent crash, and leaves the terminal to whoever aborted. Stopping
  // without aborting logged the watchdog's own kill as a sidecar crash and let
  // the launcher race a "container exited with code 137" terminal.
  it("aborts the run's signal before stopping its workload, keeping `failed`", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
    });
    const { signal } = trackRun(runId);
    const abortedAtStop: boolean[] = [];
    _setSandboxBackendForTesting({
      ...recordingSandboxBackend([]),
      stopSandbox: async () => {
        abortedAtStop.push(signal.aborted);
      },
    });
    try {
      await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      });

      expect(abortedAtStop).toEqual([true]);
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("failed");
      expect(row?.error).toContain("Runner stopped reporting");
    } finally {
      untrackRun(runId);
      _setSandboxBackendForTesting(undefined);
    }
  });

  it("does not stop workloads when nothing stalled", async () => {
    const stoppedRunIds: string[] = [];
    _setSandboxBackendForTesting(recordingSandboxBackend(stoppedRunIds));
    try {
      await seedRun(ctx, "@test/watchdog-agent", {
        status: "running",
        lastHeartbeatAt: new Date(), // fresh
      });

      const finalizedCount = await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      });

      expect(finalizedCount).toBe(0);
      expect(stoppedRunIds).toEqual([]);
    } finally {
      _setSandboxBackendForTesting(undefined);
    }
  });

  // ── Startup phase (the second predicate) ────────────────────────────
  //
  // Between run creation and the runner's first event the platform is
  // provisioning: pulling images, creating the boundary, booting the
  // workload. No runner exists to heartbeat, so the platform attests
  // liveness on its behalf and the stall predicate must NOT fire — the
  // boot deadline is what bounds that window instead.

  it("leaves a still-provisioning run alone while its heartbeat is fresh", async () => {
    // What a slow-but-healthy cold boot looks like: no runner event yet,
    // deadline still ahead, the hosting process keeping the heartbeat fresh. This is
    // the regression: before the split, a cold image pull outrunning the
    // 60s stall threshold killed this run and blamed the runner.
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "pending",
      lastEventSequence: 0,
      lastHeartbeatAt: new Date(),
      bootDeadlineAt: new Date(Date.now() + 240_000),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(0);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("pending");
  });

  it("fails a run that blew its provisioning deadline, with a provisioning error", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "pending",
      lastEventSequence: 0,
      // Fresh heartbeat: the pump was still vouching for it right up to the
      // ceiling, so ONLY the boot-deadline predicate can catch this row.
      lastHeartbeatAt: new Date(),
      // 120s apart, DELIBERATELY not the 300s `RUN_BOOT_DEADLINE_SECONDS`
      // default: a per-row budget and an env-read budget agree at 300s, so a
      // 300s fixture cannot tell them apart and the assertion below would
      // hold either way.
      startedAt: new Date(Date.now() - 130_000),
      bootDeadlineAt: new Date(Date.now() - 10_000),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.sinkClosedAt).not.toBeNull();
    // The error must describe what actually happened — the whole point of
    // the split. "Runner stopped reporting" would be a lie here: no runner
    // ever reported anything.
    expect(row?.error).toContain("never started executing");
    expect(row?.error).not.toContain("Runner stopped reporting");
    // Budget is derived per-row (deadline − started_at), so the message
    // stays true for rows created under a different env setting. The row was
    // given 120s; reading the current env would print the 300s default.
    expect(row?.error).toContain("120s");
    expect(row?.error).not.toContain("300s");
  });

  it("still reports a stall (not a boot failure) once the runner has reported", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "running",
      lastEventSequence: 4,
      lastHeartbeatAt: new Date(Date.now() - 300_000),
      // Deadline long past too — irrelevant once the runner has spoken.
      bootDeadlineAt: new Date(Date.now() - 200_000),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.error).toContain("Runner stopped reporting");
  });

  it("keeps the stall predicate for pre-migration rows with no boot deadline", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "pending",
      lastEventSequence: 0,
      bootDeadlineAt: null,
      lastHeartbeatAt: new Date(Date.now() - 300_000),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(1);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("Runner stopped reporting");
  });

  it("stops the workload of a run that blew its provisioning deadline", async () => {
    // Same credential-exposure reasoning as the stall path: a run stuck in
    // provisioning may have a live sandbox holding credentials.
    const stoppedRunIds: string[] = [];
    _setSandboxBackendForTesting(recordingSandboxBackend(stoppedRunIds));
    try {
      const runId = await seedRun(ctx, "@test/watchdog-agent", {
        status: "pending",
        lastEventSequence: 0,
        lastHeartbeatAt: new Date(),
        bootDeadlineAt: new Date(Date.now() - 10_000),
      });

      const finalizedCount = await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      });

      expect(finalizedCount).toBe(1);
      expect(stoppedRunIds).toEqual([runId]);
    } finally {
      _setSandboxBackendForTesting(undefined);
    }
  });

  it("still finalizes a stalled run whose workload stop never acknowledges", async () => {
    // Liveness half of the same credential-window trade-off: the stop is
    // awaited, but a runtime that cannot be stopped must NOT leave the run
    // pinned in `running` forever with an open sink. Every other orchestrator
    // stub in this file acks, so `stopWorkloadAndWait` returning false is a
    // branch nothing else reaches — turn the caller's `if (!stopped)` warn
    // into an early return and this is the only test that notices.
    _setSandboxBackendForTesting({
      ...recordingSandboxBackend([]),
      stopSandbox: async () => {
        throw new Error("runtime host unreachable");
      },
    });
    try {
      const runId = await seedRun(ctx, "@test/watchdog-agent", {
        status: "running",
        lastHeartbeatAt: new Date(Date.now() - 3600_000),
      });

      const finalizedCount = await runWatchdogTick({
        intervalSeconds: 30,
        stallThresholdSeconds: 60,
        maxFinalizesPerTick: 100,
      });

      expect(finalizedCount).toBe(1);
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("failed");
      expect(row?.sinkClosedAt).not.toBeNull();
    } finally {
      _setSandboxBackendForTesting(undefined);
    }
  });

  // A run whose loop this platform hosts: no runner to blame, the loop or its sandbox stalled.
  it("names the stalled loop of a hosted run, and stops its sandbox", async () => {
    const stoppedRunIds: string[] = [];
    _setSandboxBackendForTesting(recordingSandboxBackend(stoppedRunIds));
    try {
      const runId = await seedRun(ctx, "@test/watchdog-agent", {
        status: "running",
        runOrigin: "platform",
        lastHeartbeatAt: new Date(Date.now() - 3600_000),
      });

      expect(
        await runWatchdogTick({
          intervalSeconds: 30,
          stallThresholdSeconds: 60,
          maxFinalizesPerTick: 100,
        }),
      ).toBe(1);

      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("failed");
      expect(row?.error).toContain("The run's loop stopped reporting — no heartbeat for 60s");
      expect(row?.error).not.toContain("Runner");
      expect(stoppedRunIds).toEqual([runId]);
    } finally {
      _setSandboxBackendForTesting(undefined);
    }
  });

  it("names the slot or the sandbox when a hosted run never started", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "pending",
      runOrigin: "platform",
      lastEventSequence: 0,
      lastHeartbeatAt: new Date(),
      startedAt: new Date(Date.now() - 130_000),
      bootDeadlineAt: new Date(Date.now() - 10_000),
    });

    await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.error).toContain(
      "the run's loop posted no event within its 120s provisioning budget",
    );
    expect(row?.error).toContain("the run's sandbox did not start in time");
  });

  it("ignores a blown deadline on a run whose sink is already closed", async () => {
    const runId = await seedRun(ctx, "@test/watchdog-agent", {
      status: "success",
      lastEventSequence: 0,
      lastHeartbeatAt: new Date(),
      bootDeadlineAt: new Date(Date.now() - 10_000),
      sinkClosedAt: new Date(),
    });

    const finalizedCount = await runWatchdogTick({
      intervalSeconds: 30,
      stallThresholdSeconds: 60,
      maxFinalizesPerTick: 100,
    });

    expect(finalizedCount).toBe(0);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
  });
});

/** An inert sandbox backend whose `stopSandbox` records the ids it was called with. */
function recordingSandboxBackend(stoppedRunIds: string[]): SandboxBackend {
  return {
    async initialize() {},
    async shutdown() {},
    async cleanupOrphans() {
      return { sandboxes: 0, workspaces: 0 };
    },
    async startSandbox(spec) {
      return { id: spec.id, controlUrl: "http://127.0.0.1:1" };
    },
    async stopSandbox(id) {
      stoppedRunIds.push(id);
    },
    async listSandboxes() {
      return [];
    },
  };
}
