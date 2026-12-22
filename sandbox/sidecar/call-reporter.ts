// SPDX-License-Identifier: Apache-2.0

/**
 * The run's call journal on the sidecar side: every upstream call the sidecar dispatches for an
 * integration is queued here and POSTed in batches to `/internal/integration-calls` with its run's
 * token; the platform derives org, space, actor and owner from the run. Best-effort: a POST that
 * fails in transport or answers 5xx is retried once after a short backoff (`postToPlatform`; each record
 * carries its `call_id`, so a batch the platform already took is stored once), then logged and its
 * records dropped, never thrown into the call path. A drain ends by a deadline
 * ({@link CALL_JOURNAL_DRAIN_DEADLINE_MS}), whatever the platform does.
 */

import {
  CALL_JOURNAL_DRAIN_DEADLINE_MS,
  INTEGRATION_CALLS_MAX_PER_BATCH,
  observedToolNameSchema,
  type IntegrationCallRecord,
} from "@appstrate/core/sidecar-types";
import { requiredScopesFromChallenge } from "@appstrate/core/www-authenticate";
import type { IntegrationCredentialsSource } from "./integration-credentials-source.ts";
import { logger } from "./logger.ts";
import { postToPlatform } from "./platform-post.ts";

export interface CallReporter {
  /** `onUndelivered` runs when the POST carrying the record does not answer 2xx. */
  report(record: IntegrationCallRecord, onUndelivered?: () => void, runToken?: string): void;
  /**
   * Sends what is queued and resolves once every POST in flight has settled, or at the deadline.
   * Drains that overlap share the one running deadline.
   */
  drain(): Promise<void>;
  /** The same for one run's records alone, sent first; at the deadline no other run's are dropped. */
  drainRun(runToken: string): Promise<void>;
}

interface QueuedCall {
  record: IntegrationCallRecord;
  runToken: string;
  onUndelivered?: () => void;
}

const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
/** What is held at most, in full batches, all runs together: the overflow is dropped at `report`. */
const QUEUED_BATCHES = 5;
/** One POST attempt; the deadline of a drain already running when the attempt starts bounds it too. */
const POST_TIMEOUT_MS = 3_000;
const POST_RETRIES = 1;
const POST_BACKOFF = { baseMs: 200, capMs: 1_000, jitterRatio: 0.5 } as const;

export function createCallReporter(opts: {
  platformApiUrl: string;
  /** The token of the run the sandbox was started for. */
  runToken: string;
  fetchFn?: typeof fetch;
  flushIntervalMs?: number;
  maxBatch?: number;
  /** Overrides {@link CALL_JOURNAL_DRAIN_DEADLINE_MS}; tests only, to avoid waiting it out. */
  drainDeadlineMs?: number;
}): CallReporter {
  const flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const maxBatch = opts.maxBatch ?? INTEGRATION_CALLS_MAX_PER_BATCH;
  const drainDeadlineMs = opts.drainDeadlineMs ?? CALL_JOURNAL_DRAIN_DEADLINE_MS;
  let queue: QueuedCall[] = [];
  let dropped = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // One POST at a time, each run's in queue order: the journal's ids follow its calls.
  let batches: QueuedCall[][] = [];
  let sending: Promise<void> | undefined;
  let posting: { batch: QueuedCall[]; settled: Promise<void> } | undefined;
  // The running drain's deadline: it also bounds every POST attempt made while it runs.
  let drainDeadline: AbortSignal | undefined;
  // Overlapping drains (the platform's flush, then SIGTERM) share one run, hence one deadline.
  let draining: Promise<void> | undefined;
  const held = () => queue.length + batches.reduce((sum, batch) => sum + batch.length, 0);

  const undeliver = (entries: QueuedCall[]) => {
    for (const entry of entries) entry.onUndelivered?.();
  };

  const post = async (entries: QueuedCall[]): Promise<void> => {
    const calls = entries.map((entry) => entry.record);
    try {
      const res = await postToPlatform({
        platformApiUrl: opts.platformApiUrl,
        runToken: entries[0]!.runToken,
        ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
        path: "/internal/integration-calls",
        body: JSON.stringify({ calls }),
        retry: { count: POST_RETRIES, backoff: POST_BACKOFF },
        attemptTimeoutMs: POST_TIMEOUT_MS,
        deadline: () => drainDeadline,
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return;
      logger.warn("integration call report refused, records dropped", {
        status: res.status,
        records: calls.length,
      });
    } catch (err) {
      logger.warn("integration call report failed, records dropped", {
        records: calls.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    undeliver(entries);
  };

  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (dropped > 0) {
      logger.warn("integration call journal full, records dropped", { records: dropped });
      dropped = 0;
    }
    // A batch is one run's: its token is what the platform attributes the batch by.
    for (const entry of queue) {
      const last = batches.findLast((batch) => batch[0]!.runToken === entry.runToken);
      if (last && last.length < maxBatch) last.push(entry);
      else batches.push([entry]);
    }
    queue = [];
    // Nothing to send: a sender that finished at once would clear `sending` before it is assigned.
    if (sending || batches.length === 0) return;
    sending = (async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        posting = { batch, settled: post(batch) };
        await posting.settled;
      }
      posting = undefined;
      sending = undefined;
    })();
  };

  /** Out of time: what no POST has taken yet is dropped, and counted. */
  const dropUnsent = (unsent: QueuedCall[][]) => {
    let lost = 0;
    for (const batch of unsent) {
      lost += batch.length;
      undeliver(batch);
    }
    if (lost === 0) return;
    logger.warn("integration call journal drain hit its deadline, records dropped", {
      records: lost,
      deadline_ms: drainDeadlineMs,
    });
  };

  return {
    report(record, onUndelivered, runToken = opts.runToken) {
      const entry = { record, runToken, ...(onUndelivered ? { onUndelivered } : {}) };
      // A streak-ending record goes at once: the connection is shown as failing until it lands.
      if (record.credential_revision !== undefined) {
        queue.push(entry);
        flush();
        return;
      }
      if (held() >= maxBatch * QUEUED_BATCHES) {
        dropped++;
        return;
      }
      queue.push(entry);
      if (timer === undefined) {
        timer = setTimeout(flush, flushIntervalMs);
        timer.unref?.();
      }
    },
    drain() {
      if (draining) {
        flush();
        return draining;
      }
      const run = async () => {
        const deadline = AbortSignal.timeout(drainDeadlineMs);
        drainDeadline = deadline;
        flush();
        const settled = sending;
        if (settled) await settledOrAborted(settled, deadline);
        drainDeadline = undefined;
        if (deadline.aborted) dropUnsent(batches.splice(0));
      };
      draining = run().finally(() => {
        draining = undefined;
      });
      return draining;
    },
    async drainRun(runToken) {
      const deadline = AbortSignal.timeout(drainDeadlineMs);
      const own = (batch: QueuedCall[]) => batch[0]!.runToken === runToken;
      flush();
      batches = [...batches.filter(own), ...batches.filter((batch) => !own(batch))];
      while (posting && !deadline.aborted && (own(posting.batch) || batches.some(own))) {
        await settledOrAborted(posting.settled, deadline);
      }
      dropUnsent(batches.filter(own));
      batches = batches.filter((batch) => !own(batch));
    },
  };
}

function settledOrAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    void work.then(() => resolve());
  });
}

/** One dispatched call, as a call site sees it. */
export interface DispatchedCall {
  method: string;
  /** NULL for an operation of a local MCP server: its upstream requests are not seen. */
  host: string | null;
  outcome: string;
  durationMs: number;
  /** Epoch ms read where the duration starts: the call's start, whenever it is journaled. */
  startedAtMs: number;
  /** The injected credential the final response answered, `null` when it answered none. */
  credential: { revision: string | undefined } | null;
  /** The response's `WWW-Authenticate` header, when it answered with one. */
  challenge?: string | null;
  /** The token of the run the call was made for; absent, the run the sandbox was started for. */
  runToken?: string;
  /** The tool of a local MCP server's `tools/call`; `error` is `null` when it gave no answer. */
  tool?: { name: string; error: boolean | null };
}

export type CallJournal = (call: DispatchedCall) => void;

const SUCCESS_OUTCOME = /^2\d\d$/;

/**
 * The journal of one integration's calls through one bound connection (or none). A 2xx answered
 * with the injected credential carries the revision when it ends a pending rejection streak
 * (`streakEndingRevision`), and re-arms it when that record does not land (`streakNotEnded`). A 403
 * `insufficient_scope` answered on it carries the scopes the challenge named (`required_scopes`).
 */
export function connectionCallJournal(
  reporter: CallReporter,
  binding: {
    integrationId: string;
    connectionId: string | null;
    source: Pick<IntegrationCredentialsSource, "streakEndingRevision" | "streakNotEnded"> | null;
  },
): CallJournal {
  return (call) => {
    const revision =
      call.credential && binding.source && SUCCESS_OUTCOME.test(call.outcome)
        ? binding.source.streakEndingRevision(call.credential.revision)
        : undefined;
    const source = binding.source;
    // A 403 `insufficient_scope` on the injected credential names the connection's step-up demand.
    const status = Number(call.outcome);
    const requiredScopes =
      call.credential && binding.connectionId && status === 403
        ? requiredScopesFromChallenge(status, call.challenge ?? null)
        : undefined;
    // One record out of bounds refuses its whole batch: such a name is left out, the call kept.
    const tool = call.tool && {
      name: observedToolNameSchema.safeParse(call.tool.name).data,
      error: call.tool.error ?? undefined,
    };
    reporter.report(
      {
        call_id: Bun.randomUUIDv7(),
        called_at: new Date(call.startedAtMs).toISOString(),
        integration_id: binding.integrationId,
        connection_id: binding.connectionId,
        method: call.method,
        host: call.host,
        outcome: call.outcome,
        duration_ms: Math.max(0, Math.round(call.durationMs)),
        tool,
        ...(revision !== undefined ? { credential_revision: revision } : {}),
        ...(requiredScopes ? { required_scopes: requiredScopes } : {}),
      },
      revision !== undefined && source ? () => source.streakNotEnded(revision) : undefined,
      call.runToken,
    );
  };
}
