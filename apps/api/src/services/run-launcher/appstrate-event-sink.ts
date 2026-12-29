// SPDX-License-Identifier: Apache-2.0

/**
 * Run-event write-through — appends the run's transcript entries and upserts the run's
 * `llm_usage` runner row. It never writes the run row: the ingestion transaction does, once
 * (`persistEventAndAdvance`), with the usage {@link runUsageSnapshot} and the tool calls
 * {@link runToolCallCount} read from the event.
 *
 * A runner row's `cost_usd` is computed HERE, server-side, from the run's
 * kickoff rate snapshot (`runs.model_cost`) and the token counts the runner
 * reports — never from the `cost` the runner reports; see
 * {@link resolveRunnerCost}.
 *
 * This module is the single writer of the `llm_usage` runner rows.
 */

import type { EventReceipt } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import { readRunMetric, readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import type { Db } from "@appstrate/db/client";
import { modelCostSchema, type ModelCost } from "@appstrate/core/module";
import type { TokenPricingStatus } from "@appstrate/afps-runtime/runner";
import type { ModelPayer } from "@appstrate/core/model-payer";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { recordLlmUsageReliably } from "../llm-usage-retry.ts";
import { resolvePricingStatus } from "../pricing-provenance.ts";
import { cumulativeCostUsd } from "../token-cost.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { isServedByLlmProxy } from "../state/runs.ts";
import { appendTranscriptEntry, eventRejectedStep } from "../state/transcript.ts";
import type { InferenceRoute } from "@appstrate/db/schema";
import { logger } from "../../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { TokenUsage } from "./types.ts";
import { scheduleRunMetricBroadcast } from "../run-metric-broadcaster.ts";

/**
 * The running-total token usage a metric event leaves on `runs.token_usage`, replaced whole;
 * null for any other event and for a metric without a readable usage.
 */
export function runUsageSnapshot(event: RunEvent): TokenUsage | null {
  return readRunMetric(event)?.usage ?? null;
}

/** The transcript entry `event` carries, or why it is refused; null for an event that carries none. */
function carriedEntry(event: RunEvent): { entry: TranscriptEntryBody } | { error: string } | null {
  const transcript = readTranscriptEntryEvent(event);
  if (!transcript) return null;
  if (!transcript.ok) return { error: transcript.error };
  const { entry } = transcript;
  // A `run_launched` step is the platform's record of a launch (`createRun`): a runner's is forged.
  return entry.kind === "step" && entry.type === "run_launched"
    ? { error: "a run_launched step is recorded by the platform, never by a runner" }
    : { entry };
}

/** Whether {@link persistRunEvent} stores the entry of `event` as its own, not a refusal's step. */
export function storesEntry(event: RunEvent): boolean {
  const carried = carriedEntry(event);
  return carried !== null && "entry" in carried;
}

/** The tool calls an event adds to `runs.tool_call_count`: those of the assistant message it appends. */
export function runToolCallCount(event: RunEvent): number {
  const transcript = readTranscriptEntryEvent(event);
  if (!transcript?.ok) return 0;
  const { entry } = transcript;
  if (entry.kind !== "message" || entry.role !== "assistant") return 0;
  return entry.parts.filter((part) => part.type === "tool_call").length;
}

/**
 * Dispatch one {@link RunEvent} through the platform write-through table: a transcript entry is
 * appended (an invalid one is replaced by an `event_rejected` warning step), a metric feeds the
 * run's ledger, any other event writes nothing. Resolves with the id of the event's own entry,
 * `undefined` when none was stored. `executor` is a parameter so the
 * ingestion path can pass its transaction: the `runs.last_event_sequence` CAS and the write
 * commit together.
 */
export async function persistRunEvent(
  executor: Db,
  scope: SpaceScope,
  runId: string,
  event: RunEvent,
  opts:
    | { writeLedger?: false }
    | {
        writeLedger: true;
        modelSource: ModelPayer | null;
        payerUserId: string | null;
        modelCredentialId: string | null;
        inferenceRoute: InferenceRoute | null;
        modelCost?: ModelCost | null;
      } = {},
): Promise<EventReceipt | undefined> {
  const carried = carriedEntry(event);
  if (carried && "entry" in carried) {
    const id = await appendTranscriptEntry(scope, { runId }, carried.entry, executor);
    return { entryId: String(id) };
  }
  if (carried) {
    logger.warn("run event rejected: invalid transcript entry", {
      runId,
      eventType: event.type,
      error: carried.error,
    });
    await appendTranscriptEntry(
      scope,
      { runId },
      eventRejectedStep(event.type, `Event "${event.type}" was rejected: ${carried.error}`),
      executor,
    );
    return undefined;
  }

  const metric = readRunMetric(event);
  if (!metric) return undefined;
  const { usage, cost } = metric;
  if (metric.invalidUsage) logger.warn("appstrate.metric: malformed usage dropped", { runId });
  if (metric.tiersDropped)
    logger.warn("usage: malformed tier bands dropped", { runId, seam: "metric" });

  // Ledger row — only the ingestion path opts in. A runner write is never
  // retried asynchronously (a replay past settlement is refused): it throws
  // and aborts the ingestion transaction, so the sequence never advances
  // and the runner's next cumulative snapshot replaces this one.
  if (opts.writeLedger) {
    await writeRunnerLedgerRow(
      scope,
      runId,
      {
        cost,
        usage,
        modelSource: opts.modelSource,
        payerUserId: opts.payerUserId,
        modelCredentialId: opts.modelCredentialId,
        inferenceRoute: opts.inferenceRoute,
        modelCost: opts.modelCost,
      },
      { executor },
    );
    // Best-effort live broadcast, throttled per run — never blocks the
    // ingestion hot path nor fails it.
    scheduleRunMetricBroadcast(runId);
  }
  return undefined;
}

/**
 * Upsert the run's `source="runner"` row in the `llm_usage` ledger. `cost_usd`
 * is NOT `row.cost` — see {@link resolveRunnerCost}.
 *
 * The runner reports CUMULATIVE totals, so this is one row per run (partial
 * unique index `uq_llm_usage_runner_run_id`) upserted with the latest total,
 * never an append of a delta. It advances on a strictly larger `cost_usd`, or
 * an equal cost with a strictly larger token total (which keeps a zero-cost
 * model advancing) — so reorder and replay are safe.
 */
export async function writeRunnerLedgerRow(
  scope: SpaceScope,
  runId: string,
  row: {
    /** Cost as the runner computed it — see {@link resolveRunnerCost}. */
    cost: number | null;
    usage: TokenUsage | null;
    /** Run's model source — stamped as `credential_source`. */
    modelSource: ModelPayer | null;
    /** Run's payer (`runs.payer_user_id`) — stamped as the ledger `payerUserId`. */
    payerUserId: string | null;
    /** Run's pinned credential (`runs.model_credential_id`) — stamped as the ledger `credentialId`. */
    modelCredentialId: string | null;
    /** Run's inference route — see {@link isServedByLlmProxy}. */
    inferenceRoute: InferenceRoute | null;
    /** Run's kickoff rate snapshot — prices the row and classifies it. */
    modelCost?: ModelCost | null;
  },
  opts: {
    /** Executor — the ingestion transaction on the metric hot path. */
    executor?: Db;
    /**
     * Require the write to be durable before the run settles: a settled runner
     * row is claimed by a billing cursor once, by its existing serial id, so a
     * later update strands the delta.
     */
    required?: boolean;
  } = {},
): Promise<void> {
  // The proxy records every call from the provider's own response: those rows
  // are this run's ledger, and a runner row beside them would count it twice.
  if (isServedByLlmProxy(row)) return;

  // Degenerate-event skip — nothing to bill or audit. Keyed on whichever input
  // this row's cost is DERIVED from: the usage snapshot on a platform run, the
  // reported `cost` on a remote-origin run. A platform run with tokens but no
  // rates is NOT skipped — it lands as a `costUsd: 0` row carrying a pricing
  // status, and that zero must not read as "free". An event-ingesting run with
  // no `model_source` is remote-origin: the platform resolved it no model, so
  // it holds no rates (`runs_remote_has_no_platform_model`).
  const serverPriced = row.modelSource !== null;
  if (!row.usage && (serverPriced || row.cost === null)) return;

  const { costUsd, pricingStatus } = resolveRunnerCost(scope.orgId, runId, row);
  warnOnReportedCostDivergence(scope.orgId, runId, row.cost, costUsd, {
    serverPriced,
    // `required` is set only by finalize's terminal ledger barrier, which makes
    // it this producer's once-per-run hook.
    terminal: opts.required === true,
  });

  try {
    await recordLlmUsageReliably(
      {
        source: "runner",
        orgId: scope.orgId,
        runId,
        credentialSource: row.modelSource,
        payerUserId: row.payerUserId,
        credentialId: row.modelCredentialId,
        inputTokens: row.usage?.input_tokens ?? 0,
        outputTokens: row.usage?.output_tokens ?? 0,
        cacheReadTokens: row.usage?.cache_read_input_tokens ?? null,
        cacheWriteTokens: row.usage?.cache_creation_input_tokens ?? null,
        costUsd,
        pricingStatus,
      },
      {
        executor: opts.executor,
        onConflict: "runner-monotonic",
        required: opts.required,
      },
    );
  } catch (err) {
    logger.error("Failed to write runner ledger row", {
      runId,
      error: getErrorMessage(err),
    });
    throw err;
  }
}

interface RunnerCostVerdict {
  costUsd: number;
  pricingStatus: TokenPricingStatus | null;
}

/**
 * Price a runner row SERVER-SIDE, and classify what that price is worth.
 *
 * The `cost` on an `appstrate.metric` event is computed by the runner and is
 * advisory: the platform holds both factors itself — the kickoff snapshot
 * `runs.model_cost` and the reported counts — and prices them with Pi's
 * `calculateCost`, as the LLM-proxy meter does. Summed counters carry their
 * tier bands, each priced at its tier (RUN_COST.md).
 *
 * A run that dies without terminal usage (watchdog kill, crash, timeout,
 * cancel) is priced from the cumulative snapshot finalize preserved
 * (`test/integration/services/llm-usage-settlement.test.ts`).
 *
 * Never recompute from a per-event DELTA: the upsert discards a snapshot whose
 * cost went down, and only cumulative counters × constant rates is monotone.
 *
 * Cost and status come from ONE set of inputs. A NULL `model_source`
 * short-circuits both: `null` status (the platform makes no claim — that run's
 * inference is accounted elsewhere) and the pass-through cost. `model_cost` is
 * JSONB, so both halves read it narrowed: an unvalidated `{}` would classify as
 * fully priced and price it as `NaN`.
 */
function resolveRunnerCost(
  orgId: string,
  runId: string,
  row: {
    cost: number | null;
    usage: TokenUsage | null;
    modelSource: ModelPayer | null;
    modelCost?: ModelCost | null;
  },
): RunnerCostVerdict {
  if (row.modelSource === null) {
    return { costUsd: row.cost ?? 0, pricingStatus: null };
  }
  const parsedCost = modelCostSchema.safeParse(row.modelCost);
  const rates = parsedCost.success ? parsedCost.data : null;
  const usage = row.usage ?? {};
  return {
    costUsd: cumulativeCostUsd(usage, rates),
    pricingStatus: resolvePricingStatus({
      orgId,
      // The run's model label is not in the sink context, so the warn line is
      // keyed on the org alone and names the run instead.
      model: null,
      usage,
      cost: rates,
      context: { source: "runner", runId },
    }),
  };
}

/**
 * Tolerance below which the runner's figure and the server's are the same
 * number: far above float noise, far below any real formula disagreement.
 */
const REPORTED_COST_DIVERGENCE_USD = 1e-6;

/**
 * Standing parity monitor between the runner's Pi `calculateCost` and server
 * pricing. The server number is authoritative either way — this only reports
 * that the two disagreed. The reported `cost` field itself is permanent: a
 * remote-origin run (NULL `model_source`) is billed from it verbatim.
 *
 * Population: server-priced runs whose runner reported a cost — in practice
 * OAuth-subscription runs, the one platform route the LLM proxy does not serve
 * (a proxy-served run, an aliased one included, writes no runner row). Both
 * sides price each request at its tier.
 *
 * It is the only live check that `@appstrate/runner-pi` (also the CLI's remote
 * runner) prices as the server does. `runner-cost-parity.test.ts` pins the two
 * formulas on constructed input; this catches the inputs that test does not
 * model.
 *
 * Fires at most once per run, on the terminal write: the counters are
 * cumulative, so that snapshot carries the run's full gap.
 */
function warnOnReportedCostDivergence(
  orgId: string,
  runId: string,
  reportedCostUsd: number | null,
  costUsd: number,
  at: { serverPriced: boolean; terminal: boolean },
): void {
  if (!at.terminal) return;
  // The pass-through branch writes the reported number verbatim; there are no
  // two numbers to compare.
  if (!at.serverPriced || reportedCostUsd === null) return;
  const deltaUsd = reportedCostUsd - costUsd;
  if (Math.abs(deltaUsd) <= REPORTED_COST_DIVERGENCE_USD) return;
  logger.warn("llm_usage: runner-reported cost diverges from the server-computed cost", {
    runId,
    orgId,
    reportedCostUsd,
    costUsd,
    deltaUsd,
  });
}
