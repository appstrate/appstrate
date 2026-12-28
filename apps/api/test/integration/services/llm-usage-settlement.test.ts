// SPDX-License-Identifier: Apache-2.0

/**
 * Settlement invariants of the `llm_usage` ledger — the boundary where a
 * runner row stops being writable and becomes billable.
 *
 * A runner row is ONE cumulative row per run whose `cost_usd` grows during the
 * run. A billing cursor claims it by serial id the instant it is `settled`
 * (= its run reached a terminal status) and NEVER revisits that id. Three
 * things must therefore hold, and each is asserted here end-to-end:
 *
 *   1. TERMINAL BARRIER — `finalizeRun` makes the run's cumulative snapshot
 *      durable BEFORE the CAS that settles it, on every path, including the
 *      platform-synthesised terminals that carry no `result.cost`
 *      (stall watchdog, boot orphan sweep, container crash);
 *   2. POST-SETTLEMENT IMMUTABILITY — a snapshot arriving after the run went
 *      terminal (a durable-retry replay, a losing concurrent finalize) is
 *      REFUSED, not silently applied to a row someone already billed;
 *   2b. AND THE REFUSAL IS REPORTED WITH A SIGNAL-TO-NOISE RATIO OF 1 — a
 *      refusal that loses something emits exactly one `logger.error`; a refusal
 *      that loses NOTHING is silent. The distinction is the whole point:
 *      `run-launcher/execute-background.ts` synthesises a finalize on EVERY
 *      clean container exit, so every successful run replays its own last
 *      snapshot at `costUsd: 0` after settling. A status-only test drowned the
 *      real losses under one error per run (issue #997). Both halves are
 *      asserted below — the noise floor as well as the alarm.
 *      The report carries BOTH dimensions (stored / incoming / refused delta,
 *      in USD *and* in total tokens) because a refusal can lose either one
 *      alone: the advance rule is two-level, so a zero-cost model — free tier,
 *      no catalog rate, cache-only turn — loses tokens while its cost delta
 *      stays flat at 0. A one-dimensional payload would render exactly that
 *      loss class indistinguishable from the #997 noise. And the reporting is
 *      subordinate to the write: it may never cost a caller its transaction,
 *      which is why the assessment's own failure is swallowed for exactly one
 *      caller (the executor-less finalize barrier) and rethrown for every other;
 *   3. NO DURABLE QUEUE FOR RUNNER ROWS — a failed runner write propagates
 *      instead of being deferred, because a deferred replay could only land
 *      after settlement, where (2) refuses it.
 *
 * Plus the read-side rule that keeps a remote run from being counted twice:
 * the runner MIRROR of a proxy-metered run is excluded from the module-facing
 * cursor read, not merely documented for consumers.
 */

import type { ModelPayer } from "@appstrate/core/model-payer";
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { llmUsage, runs, type InferenceRoute } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import type { Db } from "@appstrate/db/client";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { logger } from "../../../src/lib/logger.ts";
import { recordLlmUsage, type LlmUsageEntry } from "../../../src/services/llm-usage-ledger.ts";
import {
  recordLlmUsageReliably,
  initLlmUsageRetryWorker,
  _resetLlmUsageRetryWorkerForTests,
} from "../../../src/services/llm-usage-retry.ts";
import {
  getRunSinkContext,
  finalizeRun,
  synthesiseFinalize,
} from "../../../src/services/run-event-ingestion.ts";
import {
  computeRunSpend,
  listLlmUsage,
  getSettledFrontierId,
} from "../../../src/services/state/runs.ts";
import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import {
  awaitRunProxyMetering,
  forwardMeteredResponse,
  recordProxyUsage,
  RUN_PROXY_METERING_WAIT_MS,
} from "../../../src/services/llm-proxy/metering.ts";
import { openaiCompletionsAdapter } from "../../../src/services/llm-proxy/openai.ts";
import type { BoundModel } from "../../../src/services/org-models.ts";

const AGENT = "@settleorg/settle-agent";
const RUN_SECRET = "c".repeat(43);

/**
 * Poll `read` until it returns a defined value. Used to observe a queue worker's
 * effect, which is inherently asynchronous. Bounded by an ATTEMPT COUNT rather
 * than a wall-clock deadline, so a slow CI box cannot turn a pass into a flake;
 * returns undefined on exhaustion and lets the caller's assertion report it.
 */
async function waitFor<T>(
  read: () => Promise<T | undefined>,
  attempts = 60,
): Promise<T | undefined> {
  for (let i = 0; i < attempts; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

async function seedSinkRun(
  ctx: TestContext,
  overrides: {
    modelSource?: ModelPayer | null;
    modelId?: string | null;
    inferenceRoute?: InferenceRoute | null;
    runOrigin?: "platform" | "remote";
    tokenUsage?: Record<string, number> | null;
    /**
     * Kickoff rate snapshot. Defaults to none, which is the `unpriced` run —
     * every ledger row the finalize barrier writes for it costs 0, because the
     * barrier's cost is computed SERVER-side from these rates × the reported
     * tokens (`resolveRunnerCost`), never from `result.cost`. A test that needs
     * the barrier to carry money must therefore hand the run its rates.
     */
    modelCost?: { input: number; output: number } | null;
  } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const runOrigin = overrides.runOrigin ?? "platform";
  // A platform run defaults to an OAuth run (`inference_route = 'sidecar'`): its loop
  // calls the subscription, so its runner row is its ledger. A remote run records no platform model.
  const platform = runOrigin === "platform";
  await db.insert(runs).values({
    id: runId,
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: "running",
    runOrigin,
    modelSource:
      overrides.modelSource !== undefined ? overrides.modelSource : platform ? "org" : null,
    modelId: overrides.modelId ?? null,
    inferenceRoute:
      overrides.inferenceRoute !== undefined
        ? overrides.inferenceRoute
        : platform
          ? "sidecar"
          : null,
    modelCost: overrides.modelCost ?? null,
    ...(platform
      ? {}
      : {
          sinkSecretEncrypted: encrypt(RUN_SECRET),
          sinkExpiresAt: new Date(Date.now() + 3600_000),
        }),
    startedAt: new Date(),
    ...(overrides.tokenUsage !== undefined ? { tokenUsage: overrides.tokenUsage } : {}),
  });
  return runId;
}

/** The single runner row of a run, or undefined. */
async function runnerRow(runId: string) {
  const [row] = await db
    .select()
    .from(llmUsage)
    .where(eq(llmUsage.runId, runId))
    .orderBy(llmUsage.id);
  return row;
}

/**
 * Terminal closure exactly as the platform synthesises it (stall watchdog, boot
 * orphan sweep, container crash): a `RunResult` that carries no `cost`.
 *
 * Delegates to the REAL entry point rather than re-deriving one, so these tests
 * break if the synthesis path stops going through finalize's terminal barrier.
 * They do NOT pin its reconstruction of the usage from `runs.tokenUsage`:
 * `finalizeRun` performs the identical reconstruction for every non-success
 * terminal, so on this `failed` shape the two paths are indistinguishable.
 */
async function synthesisedFinalize(runId: string): Promise<void> {
  await synthesiseFinalize(runId, {
    status: "failed",
    error: { message: "Server restarted while run was in progress." },
  });
}

/**
 * The refusal alarm's exact message. Pinned as a constant because operators
 * alert on the literal string — a reworded log is a broken alert, not a
 * cosmetic change.
 */
const REFUSAL_MESSAGE = "llm_usage: refused a runner snapshot on an already-settled run";

/**
 * A settled run holding a $2 / 150-token cumulative snapshot, plus the late
 * snapshot that would genuinely advance it ($9 / 600 tokens) — i.e. one the
 * diagnostic is guaranteed to reach. Shared by the two diagnostic-failure tests,
 * which are identical up to who supplies the executor.
 */
async function settledRunWithLateSnapshot(
  ctx: TestContext,
): Promise<{ runId: string; late: LlmUsageEntry }> {
  const runId = await seedSinkRun(ctx, { tokenUsage: null });
  const stored: LlmUsageEntry = {
    source: "runner",
    orgId: ctx.orgId,
    runId,
    credentialSource: "system",
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 2,
    pricingStatus: "priced" as const,
  };
  await recordLlmUsage(stored, { onConflict: "runner-monotonic" });
  await synthesisedFinalize(runId);
  return { runId, late: { ...stored, inputTokens: 400, outputTokens: 200, costUsd: 9 } };
}

/**
 * The one-sided report both diagnostic-failure paths emit before they diverge.
 * One-sided by necessity: the DB read is what failed, so only the entry's own
 * values survive — no stored total, hence neither delta. Derived from the
 * refused entry rather than hardcoded, so retuning the fixture above cannot
 * fail these tests with a diff pointing at the wrong place; the token total is
 * summed here in TS, the single place that formula lives away from SQL.
 */
function expectUnassessedRefusal(call: unknown[] | undefined, late: LlmUsageEntry): void {
  expect(call?.[0]).toBe("llm_usage: could not assess a refused runner snapshot");
  expect(call?.[1]).toEqual({
    runId: late.runId,
    orgId: late.orgId,
    incomingCostUsd: late.costUsd,
    incomingTotalTokens:
      late.inputTokens +
      late.outputTokens +
      (late.cacheReadTokens ?? 0) +
      (late.cacheWriteTokens ?? 0),
    error: "connection terminated unexpectedly",
  });
}

describe("llm_usage settlement — terminal barrier and post-settlement immutability", () => {
  let ctx: TestContext;
  // The refusal diagnostic is observable ONLY through the logger, and its value
  // is as much in what it does NOT say as in what it does — so it is spied on
  // for every test here, and installed LAST so the fixture's own writes never
  // count towards an assertion.
  let errorSpy: ReturnType<typeof spyOn<typeof logger, "error">>;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "settleorg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
    errorSpy = spyOn(logger, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    // Restored per test so sibling files sharing this process keep a real logger.
    errorSpy.mockRestore();
  });

  it("the terminal barrier skips a proxy-served run and keeps one with no recorded route", async () => {
    const usage = { input_tokens: 100, output_tokens: 50 };
    const rates = { input: 1, output: 2 };
    const proxied = await seedSinkRun(ctx, {
      modelSource: "org",
      modelId: "org-preset",
      inferenceRoute: "proxy",
      tokenUsage: usage,
      modelCost: rates,
    });
    const unrouted = await seedSinkRun(ctx, {
      modelSource: "system",
      modelId: "sys-preset",
      inferenceRoute: null,
      tokenUsage: usage,
      modelCost: rates,
    });
    await synthesisedFinalize(proxied);
    await synthesisedFinalize(unrouted);

    expect(await runnerRow(proxied)).toBeUndefined();
    expect((await runnerRow(unrouted))?.credentialSource).toBe("system");
  });

  it("a runner snapshot arriving after the run settled is refused, leaving the billed total intact", async () => {
    // The loss scenario, end to end: a metric event's ledger write fails and is
    // replayed asynchronously; the run closes meanwhile; the replay lands.
    const runId = await seedSinkRun(ctx, { tokenUsage: { input_tokens: 100, output_tokens: 50 } });

    // Snapshot #1 landed during the run: $5.
    await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 5,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );

    await synthesisedFinalize(runId);

    const [closed] = await db
      .select({ status: runs.status, sinkClosedAt: runs.sinkClosedAt, cost: runs.cost })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(closed!.status).toBe("failed");
    expect(closed!.sinkClosedAt).not.toBeNull();
    // The barrier's own write is monotone: it never regresses the $5 snapshot
    // to the zero-cost synthesised terminal.
    expect(closed!.cost).toBe(5);

    // The row is now settled — a cursor consumer may claim it by id.
    const settledRows = await listLlmUsage({});
    expect(settledRows).toHaveLength(1);
    expect(settledRows[0]!.settled).toBe(true);
    expect(settledRows[0]!.costUsd).toBe(5);

    // The late replay of a HIGHER cumulative total: refused (returns null, no
    // event), row untouched. Applying it would have raised a total whose serial
    // id the consumer already claimed and will never re-read.
    const late = await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 400,
        outputTokens: 200,
        costUsd: 9,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );
    expect(late).toBeNull();

    const row = await runnerRow(runId);
    expect(row!.costUsd).toBe(5);
    expect(row!.inputTokens).toBe(100);
    expect((await computeRunSpend(runId, ctx.orgId)).costUsd).toBe(5);

    // …and it is LOUD. This is money the platform consumed and will never
    // invoice, so the only way an operator learns about it is this line. It
    // fires exactly once (nothing before it in this test refused anything real)
    // and carries the whole picture on BOTH dimensions: the two cumulative
    // totals plus the refused delta, in USD ($4) and in tokens (600 − 150).
    // Those two deltas are the figures a human acts on. Asserting the
    // arithmetic, not just the presence of the fields, is what stops a future
    // refactor from reporting an incoming total as the loss.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [message, fields] = errorSpy.mock.calls[0]!;
    expect(message).toBe(REFUSAL_MESSAGE);
    expect(fields).toEqual({
      runId,
      orgId: ctx.orgId,
      runStatus: "failed",
      storedCostUsd: 5,
      incomingCostUsd: 9,
      refusedDeltaUsd: 4,
      storedTotalTokens: 150,
      incomingTotalTokens: 600,
      refusedDeltaTokens: 450,
    });
  });

  it("the platform's defensive second finalize of a settled run is refused SILENTLY (issue #997)", async () => {
    // The whole production shape, end to end, on the real code path. A container
    // exits 0 after POSTing its own finalize; `execute-background.ts` synthesises
    // a success finalize anyway (it cannot know the container already did), and
    // `synthesiseFinalize` carries no cost — so finalize's terminal barrier
    // re-submits the run's OWN last snapshot at `costUsd: 0` onto a row that is
    // already settled. The upsert refuses it, correctly: nothing is lost, the
    // stored total already dominates. Reporting that as a billing loss produced
    // ~25 bogus error lines per container lifetime in production (issue #997),
    // every one of them with a refused amount of 0.
    // The rates are the run's own snapshot, and the $5 below is their product
    // with the tokens — not `result.cost`, which the barrier ignores.
    // 1M×3/1e6 + 0.5M×4/1e6 = 3 + 2.
    const runId = await seedSinkRun(ctx, {
      tokenUsage: { input_tokens: 1_000_000, output_tokens: 500_000 },
      modelCost: { input: 3, output: 4 },
    });

    // 1. The container's own finalize: cost + usage, barrier writes, CAS settles.
    const run = await getRunSinkContext(runId);
    const result: TerminalRunResult = { ...emptyRunResult(), status: "success" };
    result.cost = 5;
    result.usage = { input_tokens: 1_000_000, output_tokens: 500_000 };
    await finalizeRun({ run: run!, result });

    const settled = await listLlmUsage({});
    expect(settled).toHaveLength(1);
    expect(settled[0]!.settled).toBe(true);
    expect(settled[0]!.costUsd).toBe(5);

    // 2. The defensive synthesis that follows every clean container exit.
    await synthesiseFinalize(runId, { status: "success" });

    // The row is untouched (post-settlement immutability holds) …
    const row = await runnerRow(runId);
    expect(row!.costUsd).toBe(5);
    expect(row!.inputTokens).toBe(1_000_000);
    expect(row!.outputTokens).toBe(500_000);
    // … and the run keeps the terminal status its first finalize won.
    const [runRow] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(runRow!.status).toBe("success");

    // The assertion this test exists for: not one error line for the entire
    // lifecycle. A benign trailing replay is not an incident.
    expect(errorSpy).toHaveBeenCalledTimes(0);
  });

  it("an exact duplicate replay on a settled run is refused silently", async () => {
    // Idempotence, seen from the diagnostic's side: the durable-retry replay of
    // a snapshot that already landed loses nothing, so it must not page anyone.
    // Both levels of the advance rule use STRICT inequalities precisely so this
    // case is a no-op rather than a re-emitted row.
    const runId = await seedSinkRun(ctx, { tokenUsage: null });
    const entry = {
      source: "runner" as const,
      orgId: ctx.orgId,
      runId,
      credentialSource: "system" as const,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 3,
      pricingStatus: "priced" as const,
    };
    await recordLlmUsage(entry, { onConflict: "runner-monotonic" });
    await synthesisedFinalize(runId);

    expect(await recordLlmUsage(entry, { onConflict: "runner-monotonic" })).toBeNull();

    expect((await runnerRow(runId))!.costUsd).toBe(3);
    expect(errorSpy).toHaveBeenCalledTimes(0);
  });

  it("a late EQUAL-cost snapshot with more cached tokens is still reported — the zero-cost-model loss", async () => {
    // A model with no catalog rate (or a cache-only turn) holds `cost_usd` at a
    // constant while the token columns keep climbing. The refused COST delta is
    // $0, yet the loss is real: those tokens will never reach the ledger. A
    // cost-only advance test would have called this benign and stayed quiet, so
    // the diagnostic reuses the upsert's OWN two-level predicate — and this test
    // is what proves the COALESCE'd cache arms are actually wired into it, by
    // moving nothing but `cacheWriteTokens`.
    //
    // This is also the test that pins `refusedDeltaTokens` as the sound alert
    // predicate. On this loss class every cost field reads 0, exactly like the
    // benign #997 replay; the token delta is the ONLY figure that separates
    // them. An operator (or a downstream alert) keying on `refusedDeltaUsd > 0`
    // would silently drop precisely the losses level 2 exists to catch.
    const runId = await seedSinkRun(ctx, { tokenUsage: null });
    await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 100,
        outputTokens: 50,
        cacheWriteTokens: 10,
        costUsd: 2,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );
    await synthesisedFinalize(runId);

    const late = await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 100,
        outputTokens: 50,
        cacheWriteTokens: 30,
        costUsd: 2,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );
    expect(late).toBeNull();
    expect((await runnerRow(runId))!.cacheWriteTokens).toBe(10);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [message, fields] = errorSpy.mock.calls[0]!;
    expect(message).toBe(REFUSAL_MESSAGE);
    // Cost side: three zeroes' worth of signal. Token side: 160 → 180, a
    // refused delta of 20 — the whole reason the payload carries both.
    expect(fields).toEqual({
      runId,
      orgId: ctx.orgId,
      runStatus: "failed",
      storedCostUsd: 2,
      incomingCostUsd: 2,
      refusedDeltaUsd: 0,
      storedTotalTokens: 160,
      incomingTotalTokens: 180,
      refusedDeltaTokens: 20,
    });
  });

  // The next two tests are a PAIR. Both fault the diagnostic's SELECT on a
  // settled run and both must produce the identical one-sided report; they
  // differ only in who supplied the executor, which is what decides whether the
  // error is then rethrown. Splitting hairs over one boolean is the point: it is
  // the whole difference between "a finished run never settles" and "a 2xx
  // response silently rolled back the caller's transaction".
  it("a diagnostic failure inside a caller's transaction is reported AND rethrown", async () => {
    // A caller-supplied executor means an OPEN transaction — the
    // `appstrate.metric` ingestion path. Swallowing there is worse than a missing
    // log line: the callback resolves, drizzle sends COMMIT, Postgres (measured
    // on PGlite, which is what these tests run on) turns it into ROLLBACK, and
    // the sink answers 2xx having lost the run_log row, the ledger write AND the
    // sequence advance — with nobody informed. Rethrowing restores that path's
    // documented recovery: the ingestion transaction aborts, the sequence does
    // not advance, the runner re-POSTs, and its next cumulative snapshot
    // supersedes.
    //
    // Faulted through the service's own DI seam (`opts.executor`): a real INSERT
    // with a throwing SELECT isolates the diagnostic query as the single point
    // of failure. No `mock.module()` (AGENTS.md).
    const { runId, late } = await settledRunWithLateSnapshot(ctx);
    const diagnosticBlindExecutor = {
      insert: db.insert.bind(db),
      select() {
        throw new Error("connection terminated unexpectedly");
      },
    } as unknown as Db;

    await expect(
      recordLlmUsage(late, { onConflict: "runner-monotonic", executor: diagnosticBlindExecutor }),
    ).rejects.toThrow("connection terminated unexpectedly");

    // The settled row is untouched either way — the refusal happened, only its
    // explanation failed.
    expect((await runnerRow(runId))!.costUsd).toBe(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expectUnassessedRefusal(errorSpy.mock.calls[0], late);
  });

  it("the same failure on the finalize barrier's executor-less path is reported and SWALLOWED", async () => {
    // No executor means no transaction: the terminal barrier calls the ledger
    // with `required: true` outside one, so a throw would fail `finalizeRun`
    // before its CAS and leave a finished run permanently unsettled — strictly
    // worse than the log line it replaces. This is the one caller the swallow
    // exists for, and the branch that carries the risk if the condition is ever
    // simplified away.
    //
    // `executor === db` here by construction (`opts.executor ?? db`), so the
    // fault has to be injected on `db` itself. Spying the method is narrower
    // than the alternatives and is restored immediately — see the note in the
    // comment below.
    const { runId, late } = await settledRunWithLateSnapshot(ctx);
    const selectSpy = spyOn(db, "select").mockImplementation(() => {
      throw new Error("connection terminated unexpectedly");
    });
    // Restored on BOTH outcomes: a leaked `db.select` would break every sibling
    // test in this process, including the `runnerRow` read two lines down.
    const refused = await recordLlmUsage(late, { onConflict: "runner-monotonic" }).finally(() =>
      selectSpy.mockRestore(),
    );

    // Resolves normally, reporting the no-op outcome the barrier expects.
    expect(refused).toBeNull();
    expect((await runnerRow(runId))!.costUsd).toBe(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expectUnassessedRefusal(errorSpy.mock.calls[0], late);
  });

  it("the same snapshot IS applied while the run is still open", async () => {
    // The mirror image of the test above — the guard must not freeze a live run.
    const runId = await seedSinkRun(ctx);
    await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 5,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );
    const advanced = await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 400,
        outputTokens: 200,
        costUsd: 9,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );
    expect(advanced).not.toBeNull();
    expect((await runnerRow(runId))!.costUsd).toBe(9);
  });

  it("a synthesised terminal with no result.cost still pins the run's usage before settling", async () => {
    // Watchdog / orphan-sweep shape: the RunResult is empty, and the only
    // record of what the run consumed is the `runs.tokenUsage` snapshot the
    // metric side channel wrote. Gating the barrier on `result.cost > 0` meant
    // these runs settled with no barrier at all — and, when no ledger row had
    // landed yet, with no ledger row either.
    const runId = await seedSinkRun(ctx, {
      tokenUsage: { input_tokens: 700, output_tokens: 120, cache_read_input_tokens: 40 },
    });

    await synthesisedFinalize(runId);

    const row = await runnerRow(runId);
    expect(row).toBeDefined();
    expect(row!.source).toBe("runner");
    expect(row!.inputTokens).toBe(700);
    expect(row!.outputTokens).toBe(120);
    expect(row!.cacheReadTokens).toBe(40);
    // The run row is terminal, so the ledger row is immediately billable.
    const rows = await listLlmUsage({});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.settled).toBe(true);
  });

  it("the cursor projection carries each row's pricing provenance", async () => {
    // A metering consumer sweeping the ledger must be able to tell "$0 because
    // the call was free" from "$0 because nothing could price it" — otherwise
    // it settles an unpriceable call as zero spend. The projection is the only
    // place it can learn that (it never sees the table).
    const runId = await seedSinkRun(ctx, { runOrigin: "remote", modelSource: null });
    await db.insert(llmUsage).values([
      {
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        costUsd: 0,
        pricingStatus: "unpriced" as const,
        requestId: "req_provenance_1",
      },
      {
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        costUsd: 0.5,
        pricingStatus: "priced" as const,
        requestId: "req_provenance_2",
      },
      // No verdict at all — a row written before the column existed.
      {
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        costUsd: 0.25,
        requestId: "req_provenance_3",
      },
    ]);

    const rows = await listLlmUsage({});
    expect(rows.map((r) => r.pricingStatus)).toEqual(["unpriced", "priced", null]);
  });

  it("a run that consumed nothing mints no ledger row", async () => {
    const runId = await seedSinkRun(ctx, { tokenUsage: null });
    await synthesisedFinalize(runId);
    expect(await runnerRow(runId)).toBeUndefined();
    expect(await listLlmUsage({})).toEqual([]);
  });

  it("a run that DIED without terminal usage is still priced, from its preserved snapshot", async () => {
    // The counterpart to the case above, and the one that makes the runner
    // row's cost server-computed without dropping spend. A watchdog kill or a
    // container crash synthesises a terminal `RunResult` carrying neither cost
    // nor usage — so the only record of what the run consumed is the cumulative
    // snapshot the `appstrate.metric` side channel last wrote onto
    // `runs.tokenUsage`. Finalize hands that snapshot to the terminal barrier
    // (`readLastKnownUsage`), which is precisely what the recompute prices.
    //
    // If the barrier could ever be reached with a null usage, this is the run
    // that would silently settle at $0 having really spent money.
    const runId = await seedSinkRun(ctx, {
      tokenUsage: { input_tokens: 800_000, output_tokens: 40_000 },
      modelCost: { input: 3, output: 15 },
    });

    await synthesisedFinalize(runId);

    // 0.8M×3/1e6 + 0.04M×15/1e6 = 2.4 + 0.6.
    const row = await runnerRow(runId);
    expect(row!.costUsd).toBeCloseTo(3, 9);
    expect(row!.inputTokens).toBe(800_000);
    expect(row!.outputTokens).toBe(40_000);
    expect(row!.pricingStatus).toBe("priced");
  });

  it("a run cannot settle with a stale total: a failed barrier write leaves it non-terminal", async () => {
    // The barrier is what makes settlement safe — but only if a FAILED barrier
    // write actually stops the CAS. If `required: true` ever stopped
    // propagating (or the barrier moved after the CAS), the run would flip
    // terminal while the ledger still holds the PREVIOUS cumulative total: the
    // billing cursor would claim that stale row by its serial id, once, and
    // never revisit it — the final delta silently lost.
    //
    // A CHECK constraint that rejects the terminal snapshot's cost simulates
    // the transient Postgres fault. Dropped in `finally` (with IF EXISTS) so a
    // failing assertion cannot leak it into the rest of the process.
    // Rates so the terminal snapshot below prices to exactly $7 — the barrier
    // computes the cost from them and the reported tokens, so `result.cost`
    // alone can no longer aim at the CHECK constraint.
    const runId = await seedSinkRun(ctx, { modelCost: { input: 10, output: 20 } });
    // The run already has a durable cumulative total of $3.
    await recordLlmUsage(
      {
        source: "runner",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 3,
        pricingStatus: "priced" as const,
      },
      { onConflict: "runner-monotonic" },
    );

    await db.execute(
      sql`ALTER TABLE llm_usage ADD CONSTRAINT _test_reject_barrier CHECK (cost_usd != 7)`,
    );
    try {
      const run = await getRunSinkContext(runId);
      const result: TerminalRunResult = { ...emptyRunResult(), status: "success" };
      // The terminal snapshot the barrier must make durable: $7, superseding $3.
      // 0.5M×10/1e6 + 0.1M×20/1e6 = 5 + 2.
      result.usage = { input_tokens: 500_000, output_tokens: 100_000 };
      result.cost = 7;

      // Pin the failure to the simulated barrier fault. Without naming the
      // constraint, a ReferenceError or a typo inside `finalizeRun` would throw
      // too — and would leave exactly the same "run still running, row still
      // unsettled" state, so every assertion below would pass for the wrong
      // reason. Drizzle wraps the driver error, so the constraint name is on
      // the cause, not the top-level message.
      let barrierError: unknown;
      try {
        await finalizeRun({ run: run!, result });
      } catch (err) {
        barrierError = err;
      }
      expect(barrierError).toBeDefined();
      const cause = (barrierError as { cause?: { message?: string; constraint?: string } }).cause;
      expect(
        `${(barrierError as Error).message} ${cause?.message ?? ""} ${cause?.constraint ?? ""}`,
      ).toContain("_test_reject_barrier");

      // The CAS never ran: the run is still open, so its ledger row is NOT
      // settled and no cursor consumer can claim it.
      const [runRow] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(runRow!.status).toBe("running");
      expect(runRow!.completedAt).toBeNull();

      const rows = await listLlmUsage({});
      expect(rows).toHaveLength(1);
      expect(rows[0]!.settled).toBe(false);
      // And the total is still the last DURABLE one — never the stale-but-settled
      // combination the barrier exists to prevent.
      expect(rows[0]!.costUsd).toBe(3);
      // The cursor frontier stays BELOW this row's serial id, so a billing
      // consumer cannot advance past (and thereby permanently skip) it.
      expect(await getSettledFrontierId()).toBeLessThan(rows[0]!.id);
    } finally {
      await db.execute(sql`ALTER TABLE llm_usage DROP CONSTRAINT IF EXISTS _test_reject_barrier`);
    }
  });
});

/**
 * A run the proxy serves is priced by its proxy rows alone, and a streamed
 * call's row lands only once its usage tap ends — after the client (the run's
 * loop) read the stream to its end. The loop then settles and finalizes at
 * once, so the barrier must wait for the rows still metered, or the cached
 * `runs.cost` misses the run's last call.
 */
describe("llm_usage settlement — proxy rows still metered at finalize", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "proxysettle" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
  });

  /** A proxy-served run's streamed call, read to its end, whose ledger write waits for `release`. */
  async function streamedCallMeteredLater(runId: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const upstream = new Response(
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
        'data: {"usage":{"prompt_tokens":1000,"completion_tokens":500}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
    const res = await forwardMeteredResponse(
      upstream,
      openaiCompletionsAdapter,
      {
        principal: { kind: "jwt_user", userId: ctx.user.id, orgId: ctx.orgId },
        runId,
        chatSessionId: null,
        presetId: "org-preset",
        resolved: {
          modelId: "real-model",
          apiShape: "openai-completions",
          credentialSource: "system",
          cost: { input: 3, output: 4 },
        } as BoundModel,
        started: Date.now(),
        requestId: "req_proxysettle",
      },
      {
        recordUsage: async (inputs) => {
          await gate;
          await recordProxyUsage(inputs);
        },
      },
    );
    await res.text();
    return release;
  }

  async function seedProxyRun(): Promise<string> {
    return seedSinkRun(ctx, {
      modelSource: "system",
      modelId: "org-preset",
      inferenceRoute: "proxy",
      modelCost: { input: 3, output: 4 },
    });
  }

  async function finalizeSuccess(runId: string): Promise<void> {
    const run = await getRunSinkContext(runId);
    const result: TerminalRunResult = { ...emptyRunResult(), status: "success" };
    result.usage = { input_tokens: 1000, output_tokens: 500 };
    await finalizeRun({ run: run!, result });
  }

  async function cachedSpend(runId: string) {
    const [row] = await db
      .select({ status: runs.status, cost: runs.cost, pricing: runs.costPricingStatus })
      .from(runs)
      .where(eq(runs.id, runId));
    return row!;
  }

  it("caches a cost that includes the last call's row metered after the loop settled", async () => {
    const runId = await seedProxyRun();
    const release = await streamedCallMeteredLater(runId);

    const finalize = finalizeSuccess(runId);
    await Bun.sleep(50);
    release();
    await finalize;

    // 1000×3/1e6 + 500×4/1e6, the one proxy row.
    const spend = await cachedSpend(runId);
    expect(spend.status).toBe("success");
    expect(spend.cost).toBeCloseTo(0.005, 12);
    expect(spend.pricing).toBe("priced");
  });

  it("ends a cancelled run at once, and re-caches its cost when the call is metered", async () => {
    const runId = await seedProxyRun();
    const release = await streamedCallMeteredLater(runId);

    const started = Date.now();
    await synthesiseFinalize(runId, {
      status: "cancelled",
      error: { message: "Cancelled by user" },
    });
    const elapsed = Date.now() - started;
    const settled = await cachedSpend(runId);
    release();
    expect((await awaitRunProxyMetering(runId, 1_000)).drained).toBe(true);

    expect(elapsed).toBeLessThan(RUN_PROXY_METERING_WAIT_MS / 2);
    expect(settled).toMatchObject({ status: "cancelled", cost: null });
    expect((await cachedSpend(runId)).cost).toBeCloseTo(0.005, 12);
  });

  it("does not hold finalize past its bound on a call whose metering is stuck", async () => {
    const runId = await seedProxyRun();
    const release = await streamedCallMeteredLater(runId);
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const started = Date.now();
      await finalizeSuccess(runId);
      const elapsed = Date.now() - started;

      expect(elapsed).toBeGreaterThanOrEqual(RUN_PROXY_METERING_WAIT_MS - 50);
      expect(elapsed).toBeLessThan(RUN_PROXY_METERING_WAIT_MS + 2_000);
      expect((await cachedSpend(runId)).status).toBe("success");
      expect(warnSpy).toHaveBeenCalledWith(
        "llm-proxy: run finalized with proxy metering still in flight — re-cached when it lands",
        { runId, pending: 1, timeoutMs: RUN_PROXY_METERING_WAIT_MS },
      );
    } finally {
      warnSpy.mockRestore();
      // The late row still lands, and leaves no call tracked behind this test.
      release();
      expect((await awaitRunProxyMetering(runId, 1_000)).drained).toBe(true);
    }
    const [late] = await db.select().from(llmUsage).where(eq(llmUsage.runId, runId));
    expect(late?.costUsd).toBeCloseTo(0.005, 12);
    // Landing on the settled run, it re-cached the run's spend.
    expect((await cachedSpend(runId)).cost).toBeCloseTo(0.005, 12);
  }, 10_000);
});

describe("llm_usage durable retry — runner rows are never deferred", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "retryorg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
  });

  /** Executor whose INSERT always fails — a transient Postgres fault. */
  const failingExecutor = {
    insert() {
      throw new Error("connection terminated unexpectedly");
    },
  } as unknown as Db;

  it("propagates a failed runner write instead of queueing it", async () => {
    const runId = await seedSinkRun(ctx);
    // Queueing it would mean replaying a stale cumulative total minutes later,
    // by which time the run has settled and the replay is refused — the delta
    // would be lost with no caller ever informed. Propagating rolls back the
    // ingestion transaction, so the runner re-POSTs and its NEXT cumulative
    // snapshot supersedes the lost one.
    await expect(
      recordLlmUsageReliably(
        {
          source: "runner",
          orgId: ctx.orgId,
          runId,
          credentialSource: "system",
          inputTokens: 10,
          outputTokens: 5,
          costUsd: 0.5,
          pricingStatus: "priced" as const,
        },
        { executor: failingExecutor, onConflict: "runner-monotonic" },
      ),
    ).rejects.toThrow("connection terminated unexpectedly");

    expect(await runnerRow(runId)).toBeUndefined();
  });

  it("absorbs a failed PROXY write into the durable queue and the worker PERSISTS it", async () => {
    // Proxy rows keep the queue: each is an immutable per-call fact that gets a
    // FRESH serial id when it lands, so a late replay is still swept and billed.
    //
    // The contract is not "the call did not throw" — it is that the row
    // eventually reaches Postgres. Assert the end state: after the retry worker
    // drains, the row exists with the exact figures that failed to write
    // directly. Without this, a queue that silently dropped every job would
    // still pass.
    const requestId = `req_${crypto.randomUUID()}`;

    await recordLlmUsageReliably(
      {
        source: "proxy",
        orgId: ctx.orgId,
        model: "preset-x",
        credentialSource: "system",
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.5,
        pricingStatus: "priced" as const,
        requestId,
      },
      { executor: failingExecutor, onConflict: "proxy-idempotent" },
    );

    // The direct write failed, so nothing is in Postgres yet — the row exists
    // only as a queued job.
    expect(await db.select().from(llmUsage).where(eq(llmUsage.requestId, requestId))).toHaveLength(
      0,
    );

    // Start the consumer: it replays the job against the REAL db (the failing
    // executor never travels with the job).
    await initLlmUsageRetryWorker();
    try {
      const landed = await waitFor(async () => {
        const [row] = await db
          .select()
          .from(llmUsage)
          .where(eq(llmUsage.requestId, requestId))
          .limit(1);
        return row;
      });

      expect(landed).toBeDefined();
      expect(landed!.source).toBe("proxy");
      expect(landed!.orgId).toBe(ctx.orgId);
      expect(landed!.inputTokens).toBe(10);
      expect(landed!.outputTokens).toBe(5);
      expect(landed!.costUsd).toBe(0.5);
      // A fresh serial id above any cursor watermark — that is what makes a
      // late replay billable rather than stranded behind the frontier.
      expect(landed!.id).toBeGreaterThan(0);
    } finally {
      await _resetLlmUsageRetryWorkerForTests();
    }
  });
});

describe("llm_usage cursor read — the runner mirror of a proxy-metered run is not returned", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "mirrororg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
  });

  it("excludes the mirror from list + frontier, matching computeRunSpend exactly", async () => {
    // A remote run metered per call by the llm-proxy: N proxy rows PLUS the
    // runner's cumulative mirror (credential_source NULL, because a remote run
    // resolves no platform model). Both describe the same spend.
    const runId = await seedSinkRun(ctx, { runOrigin: "remote", modelSource: null });
    await db.insert(llmUsage).values([
      {
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        costUsd: 0.4,
        pricingStatus: "priced" as const,
        requestId: "req_mirror_1",
      },
      {
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        costUsd: 0.6,
        pricingStatus: "priced" as const,
        requestId: "req_mirror_2",
      },
      { source: "runner", orgId: ctx.orgId, runId, credentialSource: null, costUsd: 1.0 },
    ]);

    const rows = await listLlmUsage({});
    expect(rows.map((r) => r.source)).toEqual(["proxy", "proxy"]);
    const swept = rows.reduce((sum, r) => sum + r.costUsd, 0);
    // A consumer that applies no filter of its own now sums exactly what the
    // canonical run-cost read reports — no double count.
    expect(swept).toBeCloseTo((await computeRunSpend(runId, ctx.orgId)).costUsd, 10);
    expect(swept).toBeCloseTo(1.0, 10);

    // The frontier is computed over the same visible set: the in-flight run's
    // invisible (and unsettled) mirror must not pin it.
    const [lastVisible] = rows.slice(-1);
    expect(await getSettledFrontierId()).toBe(lastVisible!.id);
  });

  it("keeps the runner row of a run that has no proxy rows", async () => {
    const runId = await seedSinkRun(ctx, { runOrigin: "remote", modelSource: null });
    await db
      .insert(llmUsage)
      .values({ source: "runner", orgId: ctx.orgId, runId, credentialSource: null, costUsd: 2.5 });

    const rows = await listLlmUsage({});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).toBe("runner");
    expect((await computeRunSpend(runId, ctx.orgId)).costUsd).toBe(2.5);
  });
});
