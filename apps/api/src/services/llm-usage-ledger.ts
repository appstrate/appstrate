// SPDX-License-Identifier: Apache-2.0

/**
 * Single writer of the append-only `llm_usage` ledger.
 *
 * Every producer — the inference proxy (`llm-proxy/metering.ts`), the agent
 * runner sink (`run-launcher/appstrate-event-sink.ts`, chat messages included) and a
 * conversation's title (`chat-messages/model-access.ts`) — inserts through {@link
 * recordLlmUsage} instead of building its own `db.insert(llmUsage)`. What is
 * unified here so it can't drift:
 *
 *   - the column mapping + the ledger check-constraint invariants (a proxy row
 *     carries a `request_id`; the row of a run that is a message of a conversation
 *     names that conversation too, read off the run here; a proxy row names only
 *     what still exists, as the detach-on-delete of both columns leaves it). This
 *     writer is also the sole guarantor of the runner-row birth invariant: a
 *     `source: "runner"` row is ALWAYS inserted with a non-null `runId` (from
 *     the run's own id — see the runner-monotonic upsert below, keyed on
 *     `run_id`). The DB does not enforce it with a CHECK because a run deletion legitimately detaches the row to
 *     `run_id = NULL` afterwards; the at-insert invariant lives here instead.
 *
 * The ledger is a PULL surface for modules: `PlatformServices.usage.list` /
 * `usage.settledFrontier` sweep it by serial-`id` cursor. There is no
 * per-row push notification — a broadcast could not be relied upon anyway (a
 * cumulative runner row re-fires under one id, handler errors are isolated),
 * so a consumer that must not miss spend has to read the cursor regardless.
 *
 * Runner-row write contract (the one mutable row shape on the ledger):
 *
 *   - ONE row per run, upserted monotonically — its `cost_usd` may only grow;
 *   - it stops being writable the instant its run reaches a terminal status,
 *     because that is exactly when a billing cursor may claim it by serial id
 *     (`state/runs.ts:settledSql`). A later snapshot is REFUSED and logged as a
 *     billing loss rather than applied to a claimed row — see
 *     {@link runNotTerminalSql};
 *   - consequently a runner write is never deferred to the durable retry queue
 *     (`llm-usage-retry.ts`): an asynchronous replay could only land after the
 *     run settled. Runner snapshots are cumulative, so a failed write is
 *     repaired by the next metric event or by finalize's terminal barrier.
 *
 * It is intentionally a thin insert seam, not a framework: cost is already
 * computed by each caller (they own the token→USD arithmetic and persistence
 * policy), and the runner's monotonic upsert is expressed as one opt-in flag
 * rather than a second code path. Billable producers wrap this with
 * `llm-usage-retry.ts` for durable recovery.
 */

import { getErrorMessage } from "@appstrate/core/errors";
import type { TokenPricingStatus } from "@appstrate/afps-runtime/runner";
import { db, type Db } from "@appstrate/db/client";
import { chatSessions, llmUsage, runs } from "@appstrate/db/schema";
import type { ModelPayer } from "@appstrate/core/model-payer";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { logger } from "../lib/logger.ts";
import { messageSessionOf } from "./chat-messages/is-chat-message.ts";

/**
 * One `llm_usage` row to append. Covers every producer's needs; unset optional
 * fields insert as NULL / their column default. The caller supplies the already
 * computed {@link costUsd} — this service performs no pricing arithmetic.
 */
export interface LlmUsageEntry {
  source: "proxy" | "runner";
  orgId: string;
  /** Set for a JWT-authenticated user principal. */
  userId?: string | null;
  /** Set for an API-key principal. */
  apiKeyId?: string | null;
  /** Run attribution: it also settles the conversation, a message's own or none. */
  runId?: string | null;
  /** The conversation of a call made for no run; ignored beside {@link runId}. */
  chatSessionId?: string | null;
  /** Preset id (org model row id) the caller selected — stored as `llm_usage.model`. */
  model?: string | null;
  /** Real upstream model id — SERVER-SIDE ONLY, never exposed to modules. */
  realModel?: string | null;
  /** Protocol family (`anthropic-messages`, …) — SERVER-SIDE ONLY. */
  api?: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costUsd: number;
  /**
   * Provenance of {@link costUsd} — REQUIRED, and required for a reason: a
   * `cost_usd` of 0 is unattributable on its own (free model? unpriced model?
   * cached tokens priced at zero?), and an optional field would let each new
   * producer default back into that silence. Every caller decides, via the
   * shared `pricing-provenance.ts` helper. `null` is a legitimate answer — it
   * means "this row's pricing is not this platform's fact to state" (the runner
   * mirror of a remote-origin run, whose spend was accounted elsewhere) — but
   * it must be an answer, not an omission.
   */
  pricingStatus: TokenPricingStatus | null;
  durationMs?: number | null;
  /** Proxy dedup key — required on proxy rows, null on runner rows. */
  requestId?: string | null;
  /** Which credential set reached the provider. */
  credentialSource?: ModelPayer | null;
  /**
   * The `model_provider_credentials` row that served the call — the attribution
   * of a personal credential to its owner. Null for a platform-supplied key and
   * for rows written before the column existed.
   */
  credentialId?: string | null;
  /** The member whose own credential served the call: set iff `credentialSource` is `user`. */
  payerUserId?: string | null;
}

export interface RecordLlmUsageOptions {
  /** Executor to insert with — pass a transaction on the runner ingestion path. */
  executor?: Db;
  /**
   * When set, INSERT with the runner's monotonic upsert against the partial
   * unique index `uq_llm_usage_runner_run_id` (at most one runner row per run;
   * the highest cumulative cost wins). The plain insert (proxy / chat) omits it.
   */
  onConflict?: "runner-monotonic" | "proxy-idempotent";
}

/**
 * SQL guard: the conflicting runner row's run is NOT terminal yet.
 *
 * Post-settlement immutability (the runner row's write contract). A runner row
 * is ONE cumulative row per run, and a billing consumer claims it by its serial
 * `id` the moment it is `settled` — which `state/runs.ts:settledSql` defines as
 * "its run reached a terminal status". A serial id is claimed exactly once and
 * never revisited, so an UPDATE landing after that instant raises a total nobody
 * will ever re-read: the delta is silently un-billed.
 *
 * The upsert therefore refuses to mutate a row whose run is already terminal,
 * using the SAME status predicate as `settledSql` so the two can never drift.
 * Ordering makes this a narrow window rather than a functional restriction: the
 * `appstrate.metric` ingestion path writes inside the transaction that CASes on
 * `sink_closed_at IS NULL` (a post-close event never reaches the ledger at all),
 * and `finalizeRun` writes its terminal snapshot BEFORE its own CAS. What is
 * left is a genuine concurrent-finalize race (two termination paths for the same
 * run), and it is reported as a billing-loss error rather than applied blindly.
 *
 * The structurally lossless alternative — inserting the delta as a NEW ledger
 * row so it gets a fresh, sweepable id — is blocked by the partial unique index
 * `uq_llm_usage_runner_run_id` (at most one runner row per run) and needs a
 * migration; see `docs/architecture/RUN_COST.md`.
 */
const runNotTerminalSql = sql`NOT EXISTS (
  SELECT 1 FROM ${runs}
  WHERE ${runs.id} = ${llmUsage.runId}
    AND ${runs.status} IN (${sql.join(
      terminalRunStatusValues.map((s) => sql`${s}`),
      sql`, `,
    )})
)`;

/**
 * The two dimensions the advance rule compares, per side. The four token
 * buckets never matter individually — only their COALESCE'd total does — so
 * each side carries one pre-summed token expression rather than four columns.
 */
interface AdvanceableSql {
  costUsd: SQL;
  totalTokens: SQL<number | null>;
}

/** The stored side: the conflicting row's own columns (NULL on no such row). */
const storedAdvanceableSql: AdvanceableSql = {
  costUsd: sql`${llmUsage.costUsd}`,
  totalTokens: sql<number | null>`(${llmUsage.inputTokens} + ${llmUsage.outputTokens}
    + COALESCE(${llmUsage.cacheReadTokens}, 0) + COALESCE(${llmUsage.cacheWriteTokens}, 0))`,
};

/** The candidate side inside an upsert: Postgres' `EXCLUDED` pseudo-row. */
const excludedAdvanceableSql: AdvanceableSql = {
  costUsd: sql`EXCLUDED.cost_usd`,
  totalTokens: sql<number | null>`(EXCLUDED.input_tokens + EXCLUDED.output_tokens
    + COALESCE(EXCLUDED.cache_read_tokens, 0) + COALESCE(EXCLUDED.cache_write_tokens, 0))`,
};

/**
 * Cumulative token total of an entry — the SINGLE definition of the incoming
 * side's arithmetic, used both to build the comparison and to report it. `?? 0`
 * is what `COALESCE(…, 0)` does on the stored side above.
 */
function entryTotalTokens(entry: LlmUsageEntry): number {
  return (
    entry.inputTokens +
    entry.outputTokens +
    (entry.cacheReadTokens ?? 0) +
    (entry.cacheWriteTokens ?? 0)
  );
}

/**
 * SQL predicate: `candidate` strictly ADVANCES the conflicting runner row.
 *
 * Runner rows are cumulative snapshots — tokens and cost grow together — so the
 * row must only ever advance:
 *   1. a strictly higher cumulative cost wins; else
 *   2. an EQUAL cost with a strictly higher total token count wins.
 * Level 2 is what keeps a zero-cost model (free model / no catalog rate /
 * zero-rate tokens) correct: its cost stays constant at 0 while token counts
 * keep climbing, so a cost-only rule would freeze the token columns at their
 * first values. Both levels use STRICT inequalities, so an exact duplicate
 * replay (same cost AND same tokens) is a no-op that re-emits nothing — that
 * idempotence is load-bearing for cursor consumers. Out-of-order metric events
 * and the finalize fallback can never regress either dimension.
 *
 * Built once for the two sites that MUST agree on it: the upsert's `setWhere`
 * (candidate = {@link excludedAdvanceableSql}) and the refusal diagnostic
 * {@link traceRejectedTerminalRunnerWrite} (candidate = the entry's bound
 * values), so the diagnostic can never contradict the write it explains.
 * Evaluates to NULL when there is no row to compare against (an unmatched LEFT
 * JOIN) — the diagnostic reads that as "would have inserted".
 */
function runnerAdvancesSql(candidate: AdvanceableSql): SQL<boolean | null> {
  return sql<boolean | null>`(
    ${candidate.costUsd} > ${storedAdvanceableSql.costUsd}
    OR (
      ${candidate.costUsd} = ${storedAdvanceableSql.costUsd}
      AND ${candidate.totalTokens} > ${storedAdvanceableSql.totalTokens}
    )
  )`;
}

/**
 * Append one row to `llm_usage`.
 *
 * Returns the new row's serial `id`, or `null` when a runner-monotonic upsert
 * was a no-op (an equal-or-lower cumulative total lost the conflict). DB errors
 * are NOT swallowed here — each caller decides whether to fail, retry, or
 * durably enqueue.
 */
export async function recordLlmUsage(
  entry: LlmUsageEntry,
  opts: RecordLlmUsageOptions = {},
): Promise<number | null> {
  // Birth invariant, enforced HERE since migration 0028 dropped the
  // `llm_usage_runner_has_run_id` CHECK (a detached row legitimately has
  // run_id NULL, so the DB cannot distinguish birth from detach): a
  // runner row without a run would dodge the monotonic partial unique index
  // (`WHERE source = 'runner' AND run_id IS NOT NULL`), turning every
  // cumulative snapshot into a fresh, immediately-settled row — overbilling.
  if (entry.source === "runner" && !entry.runId) {
    throw new Error("recordLlmUsage: a runner row must be born with a runId");
  }
  const executor = opts.executor ?? db;
  const { runId, chatSessionId } = entry;
  const values = {
    source: entry.source,
    orgId: entry.orgId,
    apiKeyId: entry.apiKeyId ?? null,
    userId: entry.userId ?? null,
    // A runner row is keyed on its run: without it, there is no row to advance.
    runId:
      runId && entry.source === "proxy"
        ? sql<string | null>`(SELECT ${runs.id} FROM ${runs} WHERE ${eq(runs.id, runId)})`
        : (runId ?? null),
    chatSessionId: runId
      ? messageSessionOf(runId, entry.orgId)
      : chatSessionId
        ? sql<
            string | null
          >`(SELECT ${chatSessions.id} FROM ${chatSessions} WHERE ${eq(chatSessions.id, chatSessionId)})`
        : null,
    model: entry.model ?? null,
    realModel: entry.realModel ?? null,
    api: entry.api ?? null,
    credentialSource: entry.credentialSource ?? null,
    credentialId: entry.credentialId ?? null,
    payerUserId: entry.payerUserId ?? null,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    cacheReadTokens: entry.cacheReadTokens ?? null,
    cacheWriteTokens: entry.cacheWriteTokens ?? null,
    costUsd: entry.costUsd,
    pricingStatus: entry.pricingStatus,
    durationMs: entry.durationMs ?? null,
    requestId: entry.requestId ?? null,
  };

  const inserted =
    opts.onConflict === "runner-monotonic"
      ? await executor
          .insert(llmUsage)
          .values(values)
          // Two-level monotonic upsert on the partial unique index — see
          // {@link runnerAdvancesSql} for the advance rule. Token columns are
          // bumped alongside the cost so the snapshot stays consistent.
          .onConflictDoUpdate({
            target: llmUsage.runId,
            targetWhere: sql`source = 'runner' AND run_id IS NOT NULL`,
            set: {
              inputTokens: sql`EXCLUDED.input_tokens`,
              outputTokens: sql`EXCLUDED.output_tokens`,
              cacheReadTokens: sql`EXCLUDED.cache_read_tokens`,
              cacheWriteTokens: sql`EXCLUDED.cache_write_tokens`,
              costUsd: sql`EXCLUDED.cost_usd`,
              // The status travels WITH the snapshot that won, like the token
              // columns. It describes the numbers now stored, so keeping the
              // stored one would let a row claim `priced` over token counts
              // that a later, differently-classified snapshot brought in.
              // In practice it is invariant across a run's snapshots (the rates
              // are a kickoff snapshot on `runs.model_cost`); overwriting is
              // the rule that stays correct if that ever stops being true.
              pricingStatus: sql`EXCLUDED.pricing_status`,
            },
            // The monotonic advance is additionally gated on the run still
            // being non-terminal — see {@link runNotTerminalSql}: a settled row
            // has already been claimed by its serial id, so growing it strands
            // the delta.
            setWhere: sql`${runNotTerminalSql} AND ${runnerAdvancesSql(excludedAdvanceableSql)}`,
          })
          .returning({ id: llmUsage.id })
      : opts.onConflict === "proxy-idempotent"
        ? await executor
            .insert(llmUsage)
            .values(values)
            // A DB client can lose the INSERT acknowledgement after Postgres
            // committed it. Durable retry replays the exact same request_id;
            // the partial unique index turns that uncertain outcome into a
            // clean no-op instead of a duplicate ledger row.
            .onConflictDoNothing({
              target: llmUsage.requestId,
              where: sql`source = 'proxy' AND request_id IS NOT NULL`,
            })
            .returning({ id: llmUsage.id })
        : await executor.insert(llmUsage).values(values).returning({ id: llmUsage.id });

  const llmUsageId: number | null = inserted[0]?.id ?? null;
  if (llmUsageId === null) {
    // A runner no-op is either a harmless replay (an equal-or-lower cumulative
    // snapshot) or the post-settlement rejection above — which is a real,
    // silent-until-now loss of billable spend and must leave a trace. One PK
    // lookup on the run tells the two apart, and only ever runs on a no-op.
    if (entry.source === "runner" && entry.runId) {
      await traceRejectedTerminalRunnerWrite(executor, entry);
    }
    return null;
  }

  return llmUsageId;
}

/**
 * Log the post-settlement rejection of a late runner snapshot (see
 * {@link runNotTerminalSql}) — but ONLY when that snapshot would genuinely have
 * advanced the stored row. Called only when the monotonic upsert wrote nothing,
 * and only for runner rows.
 *
 * A no-op upsert has two unrelated causes: the terminal barrier refused a real
 * delta (billing loss — the error below), or the snapshot was an equal-or-lower
 * cumulative replay with nothing to add (benign — silence). Every successful run
 * produces one of the latter, which is why a status-only test drowned the real
 * losses under one error per run: `run-launcher/execute-background.ts`
 * synthesises a finalize whenever the loop ran to its end, and
 * `synthesiseFinalize` carries no cost, so finalize's terminal ledger barrier
 * re-submits the run's own last snapshot at `costUsd: 0` once the run settled.
 *
 * The advance test is the SAME predicate the upsert gates on
 * ({@link runnerAdvancesSql}), evaluated in Postgres against the stored row, so
 * the diagnostic cannot drift from the write it explains — and no comparison
 * value crosses the SQL/TS boundary. Only a definitive `false` is silence: NULL
 * means the run carries no runner row, i.e. the snapshot would have INSERTed, so
 * it is still reported. A run row that vanished (deleted mid-flight) is not a
 * rejection — the conflicting row was detached to `run_id = NULL` and the insert
 * took the plain path.
 */
async function traceRejectedTerminalRunnerWrite(executor: Db, entry: LlmUsageEntry): Promise<void> {
  const incomingTotalTokens = entryTotalTokens(entry);
  // Bound parameters reach Postgres untyped; the casts pin them instead of
  // leaning on the surrounding operands to resolve them.
  const incoming: AdvanceableSql = {
    costUsd: sql`${entry.costUsd}::double precision`,
    totalTokens: sql<number | null>`${incomingTotalTokens}::integer`,
  };
  try {
    const [row] = await executor
      .select({
        status: runs.status,
        storedCostUsd: llmUsage.costUsd,
        storedTotalTokens: storedAdvanceableSql.totalTokens,
        advances: runnerAdvancesSql(incoming),
      })
      .from(runs)
      .leftJoin(llmUsage, and(eq(llmUsage.runId, runs.id), eq(llmUsage.source, "runner")))
      .where(eq(runs.id, entry.runId!))
      .limit(1);
    if (!row || !(terminalRunStatusValues as readonly string[]).includes(row.status)) return;
    if (row.advances === false) return;
    // BOTH dimensions, because a refusal can lose either one: a zero-cost model
    // holds `cost_usd` flat while tokens climb, so a token-only loss reports
    // three zeroes on the cost side. `refusedDeltaTokens > 0` is what separates
    // it from a benign replay — never `refusedDeltaUsd`.
    logger.error("llm_usage: refused a runner snapshot on an already-settled run", {
      runId: entry.runId,
      orgId: entry.orgId,
      runStatus: row.status,
      storedCostUsd: row.storedCostUsd,
      incomingCostUsd: entry.costUsd,
      refusedDeltaUsd: entry.costUsd - (row.storedCostUsd ?? 0),
      storedTotalTokens: row.storedTotalTokens,
      incomingTotalTokens,
      refusedDeltaTokens: incomingTotalTokens - (row.storedTotalTokens ?? 0),
    });
  } catch (err) {
    // Reported at `error`, not warn: an unassessed refusal may be a real billing
    // loss, and a diagnostic that cannot run in a billing path is itself
    // actionable. The honest cost — runner no-ops are NOT rare (every duplicate
    // cumulative metric event is one, not just the finalize replay), so a
    // systematically failing SELECT hides refusals at that volume.
    logger.error("llm_usage: could not assess a refused runner snapshot", {
      runId: entry.runId,
      orgId: entry.orgId,
      incomingCostUsd: entry.costUsd,
      incomingTotalTokens,
      error: getErrorMessage(err),
    });
    // Swallowing is for ONE caller: the finalize barrier passes no executor
    // (`recordLlmUsage` resolves `opts.executor ?? db`) and runs outside any
    // transaction, where a throw would fail a `required: true` write and leave a
    // finished run permanently unsettled. A caller-supplied executor is an open
    // transaction (`appstrate.metric` ingestion), and swallowing inside one is
    // worse than a missing log line: on PGlite the callback then resolves,
    // drizzle sends COMMIT, Postgres turns it into ROLLBACK, and the sink
    // answers 2xx having lost the ledger write and the sequence
    // advance. Rethrowing keeps that path's documented recovery — the runner
    // re-POSTs and its next cumulative snapshot supersedes.
    if (executor !== db) throw err;
  }
}
