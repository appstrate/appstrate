// SPDX-License-Identifier: Apache-2.0

/**
 * `runRemote` — remote execution path for `appstrate run`.
 *
 * Trigger: `POST /api/agents/:scope/:name/run` returns `201` + the bare
 * created run resource (same shape as `GET /runs/:id` — we read its `id`)
 * and the platform starts the run (same path as the dashboard
 * "Run" button). The CLI then polls `GET /api/runs/:id` until the run is
 * terminal, and reconciles the final RunResult/error/cost from that record.
 *
 * The run's transcript is tailed from `GET /api/runs/:id/transcript?after=`
 * on the same ticks (the realtime stream does not read the CLI's bearer), and
 * each entry goes through the same console sink as a local run: the human
 * output and the `--json` lines read the same in both modes. Once the run is
 * terminal the tail is drained before the token/cost line and the finalize.
 *
 * Signal handling: what an abort means is the caller's decision, passed
 * as `onSignal` (see `signal-policy.ts` for how it is resolved).
 * `"cancel"` POSTs `/api/runs/:id/cancel` once and keeps polling until
 * the run reaches a terminal status, so the user observes the final
 * state. `"detach"` leaves the platform-side run untouched and stops
 * tailing — the run outlives the CLI, exactly like closing a dashboard
 * tab. Idempotency-Key on the trigger POST guards against accidental
 * double submission across CLI retries.
 */

import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { TERMINAL_RUN_STATUSES, type RunWireDto } from "@appstrate/shared-types";
import { runPath } from "@appstrate/core/dashboard-addresses";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import { publicTranscriptEntrySchema, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { transcriptEntryEvent } from "@appstrate/afps-runtime/events";
import { problemFields, retryAfterMs } from "../../lib/api.ts";
import type { Attachment } from "./attachments.ts";
import { createConsoleSink } from "./sink.ts";
import {
  announceLaunch,
  connectionRefusalLines,
  parseLaunchItems,
  type LaunchItem,
} from "./launch-warnings.ts";
import type { Verbosity } from "./format.ts";

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Retry attempts for transient 5xx on the trigger POST + record poll. */
const TRANSIENT_RETRY_DELAYS_MS = [500, 1_500];
/**
 * Bail out of the tail once the record poll has failed for this long without a
 * success. `fetchRunRecord` throws on any non-2xx (incl. 5xx) or network error;
 * the poll loop swallows those and retries so a blip doesn't abort a live run —
 * but a PERSISTENT failure (server down, run row deleted, auth revoked) would
 * otherwise spin the loop forever because it can never observe a terminal
 * status. A duration rather than a count, so the tolerance does not depend on
 * the poll cadence; it restarts on every successful fetch.
 */
const DEFAULT_RECORD_POLL_FAILURE_BUDGET_MS = 120_000;
/** Attempts of the final transcript drain, after the terminal status. */
const FINAL_DRAIN_ATTEMPTS = 5;
/** Wait before the tail tries again after a 429 that names no `Retry-After`. */
const DEFAULT_RATE_LIMIT_WAIT_MS = 10_000;
/** Longest wait of the final drain: a `Retry-After` is the platform's, and the CLI must exit. */
const DEFAULT_MAX_DRAIN_WAIT_MS = 60_000;
/** Attempts at each request of an upload, all but the first after the wait the platform asks for. */
const UPLOAD_ATTEMPTS = 5;
/** Entries asked per transcript page; a full page is followed at once by the next. */
const TRANSCRIPT_PAGE_LIMIT = 200;
/** The run ended `input_required`: neither done nor failed, it waits for an answer. */
export const EXIT_INPUT_REQUIRED = 2;

// `RunStatus` and `TerminalRunStatus` are imported from `@appstrate/shared-types`
// (themselves derived from the Drizzle pgEnum in `packages/db`) — single source
// of truth across server, CLI, and dashboard. They used to be re-exported from
// here as well; nothing ever imported them from this module (both consumers,
// `run.ts` and the test suite, take them from `@appstrate/shared-types`
// directly), so the re-export was a second name for the same type and is gone.

/** Subset of `GET /api/runs/:id`, derived from the wire DTO so spelling drift fails to compile. */
export type RemoteRunRecord = Pick<
  RunWireDto,
  | "id"
  | "status"
  | "packageId"
  | "spaceId"
  | "orgId"
  | "input"
  | "result"
  | "error"
  | "checkpoint"
  | "cost"
  | "token_usage"
  | "started_at"
  | "completed_at"
  | "duration"
  | "version_label"
  | "model_label"
  | "model_source"
>;

/**
 * How the tail ended. A discriminated union rather than an optional
 * `detached` flag: the detached variant genuinely has no terminal status,
 * no final record, and no exit code, and the type system should say so —
 * a caller cannot accidentally read a status the run never reached.
 */
export type RemoteRunOutcome =
  | {
      kind: "terminal";
      runId: string;
      status: TerminalRunStatus;
      /** Final run record fetched from `GET /api/runs/:id`. */
      record: RemoteRunRecord;
      /**
       * Process exit code suggested by the outcome. `0` for success,
       * {@link EXIT_INPUT_REQUIRED} for a run that ended on a question,
       * `1` for any other terminal status (cancelled / failed / timeout).
       */
      exitCode: number;
    }
  | {
      kind: "detached";
      runId: string;
      // No `exitCode` on purpose: the run has no terminal state, and on
      // the signal path the shutdown coordinator owns the process exit
      // code (128 + signal number).
    };

export class RemoteRunError extends Error {
  override readonly name = "RemoteRunError";
  readonly hint?: string;
  readonly status?: number;
  readonly body?: unknown;
  /** How long the platform asked the caller to wait (`Retry-After`), on a 429. */
  readonly retryAfterMs?: number;
  constructor(
    message: string,
    opts: { hint?: string; status?: number; body?: unknown; retryAfterMs?: number } = {},
  ) {
    super(message);
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.hint !== undefined) this.hint = opts.hint;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.body !== undefined) this.body = opts.body;
  }
}

export interface RunRemoteOptions {
  /** Pinned instance origin (e.g. `https://app.example.com`). */
  instance: string;
  /** Bearer token (`apst_…` or OIDC JWT). */
  bearerToken: string;
  /** Space id (`X-Space-Id`), sent only when set: an API key pins its own. */
  spaceId?: string | undefined;
  /** Organization id (`X-Org-Id`). Required for cookie/JWT auth contexts. */
  orgId?: string | undefined;

  /** Agent scope (`@scope`). */
  scope: string;
  /** Agent name (no scope). */
  name: string;
  /** Optional `?version=` override forwarded to the trigger endpoint. */
  spec?: string | undefined;

  /** What is said to the agent, sent as it was written. */
  message?: string | undefined;
  /** Files sent with the message, or as the message: uploaded first, in this order. */
  attachments?: readonly Attachment[];
  /** Run input — forwarded to the trigger body. */
  input: Record<string, unknown>;
  /** Model id override (or `null` to clear). */
  modelId?: string | null;
  /** `--connection` picks, sent as the trigger body's `connection_overrides`. */
  connectionOverrides?: ConnectionOverrides | undefined;

  /** `Idempotency-Key` for the trigger POST. */
  idempotencyKey?: string | undefined;

  /**
   * What a `signal` abort means for the platform-side run — resolved by
   * `resolveSignalPolicy` (see `signal-policy.ts`). `"cancel"` POSTs the
   * cancel endpoint and keeps tailing to the terminal state; `"detach"`
   * leaves the run running and stops tailing. Defaults to `"cancel"`,
   * the historical behaviour.
   */
  onSignal?: "cancel" | "detach";

  /** When true, emit each event as JSONL on stdout. Otherwise human-format. */
  json: boolean;
  /**
   * Tool-call rendering verbosity for the human sink. Mirrors the local
   * `--verbose` / `--quiet` flag wiring so output is byte-identical
   * across local and remote paths. Default `"normal"`.
   */
  verbosity?: Verbosity;
  /**
   * Optional path — final RunResult JSON written here. Shape parity
   * with the local path's `--output`: top-level keys match the AFPS
   * `RunResult` (`output`, `error`, `status`, `durationMs`, `cost`),
   * reconstructed from the run record (`runs.result`). Two remote-only extras (`runId`,
   * `instance`) are added for debuggability.
   */
  outputPath?: string | undefined;
  /** Label printed on the "→ running …" stderr line. */
  bundleLabel: string;

  // ─── Dependency injection (testing) ──────────────────────────────────
  /** Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Polling cadence between run-record fetches (ms). Default 1500. */
  pollIntervalMs?: number;
  /**
   * Cadence between transcript page fetches (ms). Default twice `pollIntervalMs`: the route
   * is rate-limited per caller, and several runs may share one token.
   */
  transcriptIntervalMs?: number;
  /** How long the record poll may fail without a success before the CLI gives up (ms). Default 120000. */
  recordFailureBudgetMs?: number;
  /** Cap on each wait of the final transcript drain, `Retry-After` included (ms). Default 60000. */
  maxDrainWaitMs?: number;
  /** Per-request timeout (ms). Default 30000. */
  requestTimeoutMs?: number;
  /**
   * Backoff schedule (ms) for transient-5xx trigger retries — one entry per
   * retry, so the length bounds the retry count. Defaults to
   * `TRANSIENT_RETRY_DELAYS_MS`; tests inject ~1 ms delays to avoid real
   * backoff sleeps without changing the attempt-counting semantics.
   */
  transientRetryDelaysMs?: number[];
  /** Output writer for stdout (`--json` / final result). Defaults to `process.stdout.write`. */
  writeStdout?: (chunk: string) => void;
  /** Output writer for human-facing status lines. Defaults to `process.stderr.write`. */
  writeStderr?: (chunk: string) => void;
  /** File writer for `--output`. Defaults to `node:fs/promises#writeFile`. */
  writeFile?: (path: string, contents: string) => Promise<void>;
}

/**
 * Trigger a remote run and tail it to terminal status — or, when
 * `onSignal: "detach"` and a signal arrives, stop tailing and leave the
 * run alive on the platform.
 *
 * Returns the outcome regardless of success/failure — the caller decides
 * whether to set `process.exitCode`. Throws only on hard failures
 * (network error before the trigger lands, or a non-recoverable HTTP
 * error mid-poll). A run that runs to a `failed` terminal status is a
 * normal return path.
 */
export async function runRemote(
  opts: RunRemoteOptions,
  signal: AbortSignal,
): Promise<RemoteRunOutcome> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const transcriptIntervalMs = opts.transcriptIntervalMs ?? pollIntervalMs * 2;
  const recordFailureBudgetMs = opts.recordFailureBudgetMs ?? DEFAULT_RECORD_POLL_FAILURE_BUDGET_MS;
  const maxDrainWaitMs = opts.maxDrainWaitMs ?? DEFAULT_MAX_DRAIN_WAIT_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const writeStderr = opts.writeStderr ?? ((chunk) => process.stderr.write(chunk));
  const writeStdout = opts.writeStdout ?? ((chunk) => process.stdout.write(chunk));
  const writeFile =
    opts.writeFile ??
    ((path, contents) =>
      import("node:fs/promises").then((m) => m.writeFile(path, contents, "utf8")));

  // ─── 1. Upload the files, trigger the run ──────────────────────────
  const files: string[] = [];
  const uploadDeps = { fetchImpl, requestTimeoutMs, writeStderr };
  for (const attachment of opts.attachments ?? []) {
    files.push(await uploadAttachment(opts, attachment, signal, uploadDeps));
    signal.throwIfAborted();
  }
  const { runId, warnings } = await triggerRun(opts, files, { fetchImpl, requestTimeoutMs });

  // Same helper as the local path, so both modes print the same preamble.
  announceLaunch({
    type: "appstrate.remote.triggered",
    json: opts.json,
    bundleLabel: opts.bundleLabel,
    instance: opts.instance,
    run: { runId, warnings },
    writeStdout,
    writeStderr,
  });

  // ─── 1b. Set up the local console sink ─────────────────────────────
  //
  // The same sink as the local path, so the trailing metric line and the
  // finalize line read the same in both modes. Both writers are forwarded:
  // leaving `writeStderr` unset would fall back to the global stream.
  const consoleSink: EventSink = createConsoleSink({
    json: opts.json,
    verbosity: opts.verbosity ?? "normal",
    writeStdout,
    writeStderr,
  });

  // ─── 2. Signal wiring ──────────────────────────────────────────────
  //
  // `"cancel"`: single-shot cancel POST on the first `abort` event.
  // Polling continues until the server flips status to `cancelled` (or
  // any other terminal), so the user always observes the final state
  // before the CLI exits.
  //
  // `"detach"`: no cancel POST at all. The abort only raises a flag the
  // poll loop reads, so the CLI unwinds while the platform-side run
  // keeps going. Cancelling here would destroy a healthy run on behalf
  // of a caller (CI wrapper, supervisor, harness) that only ever asked
  // the CLI process to go away.
  const onSignal = opts.onSignal ?? "cancel";
  let cancelRequested = false;
  let detachRequested = false;
  const onAbort = (): void => {
    if (onSignal === "detach") {
      detachRequested = true;
      return;
    }
    if (cancelRequested) return;
    cancelRequested = true;
    if (!opts.json) writeStderr(`\nshutdown received, cancelling remote run...\n`);
    void cancelRun(opts, runId, { fetchImpl, requestTimeoutMs }).catch((err: unknown) => {
      if (!opts.json) {
        const msg = getErrorMessage(err);
        writeStderr(`warn: cancel POST failed: ${msg}\n`);
      }
    });
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  // ─── 3. Poll loop ──────────────────────────────────────────────────
  //
  // One record fetch per tick, the first one immediately, so a very short
  // run finalizes without waiting a tick.
  let recordFailingSince: number | undefined;
  let lastRecordError: unknown;

  // The position of the last entry rendered: the next page starts after it.
  let transcriptAfter: string | undefined;
  let lastTailAt = 0;
  let tailNotBefore = 0;
  let warnedUnreadableEntry = false;
  let transcriptRouteAnswered = false;
  let transcriptUnavailable = false;
  /**
   * An instance older than the transcript route answers it 404 (or 405) from the first read: the
   * run is shown without its transcript, and its own status decides the exit code. Once a page
   * was served, the same answer is a failure like any other.
   */
  const markedUnavailable = (err: unknown): boolean => {
    if (transcriptRouteAnswered || !(err instanceof RemoteRunError)) return false;
    if (err.status !== 404 && err.status !== 405) return false;
    transcriptUnavailable = true;
    writeStderr(
      `warn: ${opts.instance} serves no run transcript (GET /api/runs/{id}/transcript answered ${err.status}), ` +
        "so the run's messages and tool calls are not shown — upgrade the instance to see them.\n",
    );
    return true;
  };
  /** Render every entry stored after `transcriptAfter`. Throws when a page cannot be fetched. */
  const tailTranscript = async (): Promise<void> => {
    lastTailAt = Date.now();
    for (;;) {
      const page = await fetchTranscriptPage(opts, runId, transcriptAfter, {
        fetchImpl,
        requestTimeoutMs,
      });
      transcriptRouteAnswered = true;
      for (const { id, entry } of page.entries) {
        if (entry) await consoleSink.handle(transcriptEntryEvent(runId, entry));
        else if (!warnedUnreadableEntry) {
          warnedUnreadableEntry = true;
          writeStderr(
            "warn: this run holds a transcript entry this CLI cannot read, so it is skipped — " +
              "update the CLI (`appstrate self-update`) to see everything.\n",
          );
        }
        transcriptAfter = id;
      }
      if (!page.hasMore) return;
    }
  };
  /** One tick's tail: paced, and a failed page is retried on a later tick. */
  const tailOnTick = async (): Promise<void> => {
    if (transcriptUnavailable) return;
    if (Date.now() < Math.max(tailNotBefore, lastTailAt + transcriptIntervalMs)) return;
    try {
      await tailTranscript();
    } catch (err) {
      if (markedUnavailable(err)) return;
      if (err instanceof RemoteRunError && err.status === 429) {
        tailNotBefore = Date.now() + (err.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS);
      }
      if (!opts.json)
        writeStderr(`warn: transcript refresh failed (will retry): ${getErrorMessage(err)}\n`);
    }
  };
  /**
   * The tail once the run is terminal: retried, and `false` when entries are still missing. Each
   * wait is capped and ends on the run's signal; once it has fired, a failed attempt is the last.
   */
  const drainTranscript = async (): Promise<boolean> => {
    for (let attempt = 1; ; attempt++) {
      if (transcriptUnavailable) return true;
      // Set by a 429 (its `Retry-After`) or by the previous failed attempt.
      const wait = Math.min(tailNotBefore - Date.now(), maxDrainWaitMs);
      if (wait > 0) await sleepAbortable(wait, signal).catch(() => {});
      try {
        await tailTranscript();
        return true;
      } catch (err) {
        if (markedUnavailable(err)) return true;
        if (attempt >= FINAL_DRAIN_ATTEMPTS || signal.aborted) {
          writeStderr(
            `error: the run's transcript is incomplete — it could not be read to the end: ${getErrorMessage(err)}\n`,
          );
          return false;
        }
        tailNotBefore =
          Date.now() +
          (err instanceof RemoteRunError && err.status === 429
            ? (err.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS)
            : pollIntervalMs);
      }
    }
  };

  /**
   * Unwind the detach path: tell the caller where the run went and
   * return without a terminal state.
   *
   * Deliberately does NOT call `consoleSink.finalize(...)`, synthesize
   * the trailing `appstrate.metric` line, or write the `--output` file.
   * The run has no terminal status yet — printing `[run complete]` /
   * `[run failed]` or persisting a RunResult would fabricate one, and a
   * fabricated status is worse than a missing one for the scripted
   * callers this path exists for.
   */
  const finishDetached = (): RemoteRunOutcome => {
    if (opts.json) {
      // Mirrors the kickoff `appstrate.remote.triggered` envelope so a
      // `jq` pipeline can pair "run started here" with "CLI let go here".
      writeStdout(
        JSON.stringify({ type: "appstrate.remote.detached", runId, instance: opts.instance }) +
          "\n",
      );
    } else {
      writeStderr(`\ndetached — run ${runId} is still running on ${opts.instance}\n`);
      writeStderr(`  follow it with: appstrate api GET /api/runs/${runId}\n`);
    }
    return { kind: "detached", runId };
  };

  // The signal can land before the first poll (a supervisor reaping the
  // process while the trigger POST was in flight, or an already-aborted
  // signal passed in). Unwind without opening the loop at all.
  if (detachRequested) return finishDetached();

  let finalRecord: RemoteRunRecord;
  let transcriptComplete: boolean;
  while (true) {
    // Transient failures (network blip, 5xx) are non-fatal: we warn and
    // reattempt on the next tick. Crashing the whole runner because a
    // single record refresh hiccupped would lose any in-flight cancellation.
    await tailOnTick();
    try {
      const record = await fetchRunRecord(opts, runId, { fetchImpl, requestTimeoutMs });
      recordFailingSince = undefined;
      if (TERMINAL_RUN_STATUSES.has(record.status)) {
        finalRecord = record;
        // Entries stored before the terminal status was read: the rest of the transcript.
        transcriptComplete = await drainTranscript();
        break;
      }
    } catch (err) {
      lastRecordError = err;
      recordFailingSince ??= Date.now();
      // Bound the retries so a persistent failure can't hang the CLI
      // forever — a terminal status would never be observed otherwise.
      if (Date.now() - recordFailingSince >= recordFailureBudgetMs) {
        const status = err instanceof RemoteRunError ? err.status : undefined;
        throw new RemoteRunError(
          `Gave up tailing run ${runId}: the run record could not be fetched for ` +
            `${Math.round((Date.now() - recordFailingSince) / 1000)}s (last error: ${getErrorMessage(lastRecordError)}).`,
          {
            ...(status !== undefined ? { status } : {}),
            hint: `The run may still be executing on ${opts.instance}; check it in the dashboard or retry \`appstrate run\`.`,
          },
        );
      }
      if (!opts.json) {
        const msg = getErrorMessage(err);
        writeStderr(`warn: run record refresh failed (will retry): ${msg}\n`);
      }
    }

    // Wait for the next tick — abortable so cancellation kicks in fast.
    await sleepAbortable(pollIntervalMs, signal).catch(() => {
      // Sleep aborts are normal once the user hits Ctrl-C — we still
      // want the next loop iteration to fetch the now-cancelled status.
    });

    if (detachRequested) return finishDetached();
  }

  const status = finalRecord.status as TerminalRunStatus;
  const exitCode = remoteExitCode(status, transcriptComplete);

  // ─── 4. Synthesize the trailing metric + finalize ──────────────────
  //
  // The platform absorbs `appstrate.metric` events at ingestion time
  // (they update `runs.tokenUsage` + the LLM-usage ledger) and stores no
  // event the CLI could read back. Without this synthesis the user would
  // lose the `∑ tokens in=… out=…  $cost` line at the end of every remote
  // run — a visible local↔remote divergence. We rebuild the equivalent
  // event from the run record's `token_usage` + `cost` fields and
  // dispatch it through the same sink.
  const metricEvent = buildMetricEvent(finalRecord);
  if (metricEvent) await consoleSink.handle(metricEvent);

  // Finalize delegates the `[run complete]` / `[run failed]` / `[waiting for an answer]` line to
  // the local sink, matching local mode byte-for-byte. JSONL mode's
  // `appstrate.finalize` envelope is emitted at the same point in the
  // event stream as local. The `--output` file write is handled below
  // (not via the sink's `outputPath` option) so the runner's `writeFile`
  // DI works for tests without monkeypatching `node:fs/promises`.
  const reconstructedResult = buildRunResultPayload(finalRecord, status);
  await consoleSink.finalize(reconstructedResult);
  // Its agent deleted since, the run has no page.
  if (status === "input_required" && finalRecord.packageId && !opts.json) {
    const scope = { org: finalRecord.orgId, space: finalRecord.spaceId };
    const page = new URL(runPath(scope, finalRecord.packageId, runId), opts.instance);
    writeStdout(`  Answer on the run's page: ${page.href}\n`);
  }

  if (opts.outputPath !== undefined) {
    await writeFile(opts.outputPath, JSON.stringify(reconstructedResult, null, 2) + "\n");
  }

  return { kind: "terminal", runId, status, record: finalRecord, exitCode };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface HttpDeps {
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
}

function platformHeaders(opts: RunRemoteOptions, extra: Record<string, string> = {}): Headers {
  const h = new Headers({
    Authorization: `Bearer ${opts.bearerToken}`,
    Accept: "application/json",
    ...extra,
  });
  if (opts.spaceId) h.set("X-Space-Id", opts.spaceId);
  if (opts.orgId) h.set("X-Org-Id", opts.orgId);
  return h;
}

/**
 * Build a URL relative to `opts.instance`. Path is appended verbatim —
 * callers must encode their own runId etc. when needed (we deliberately
 * do NOT encode scope/name here; see `triggerRun` for the rationale).
 */
function apiUrl(opts: RunRemoteOptions, path: string): URL {
  return new URL(path, opts.instance);
}

/** A 409 `missing_integration_connection` as one indented line per item; else the platform's reason. */
function refusalHint(body: unknown): string | undefined {
  const lines = connectionRefusalLines(body);
  return lines
    ? `the launch was refused:${lines.map((line) => `\n  ${line}`).join("")}`
    : problemFields(body).detail;
}

/**
 * Uploads one file and returns its address. The bytes go where the platform says, which may be a
 * storage host: under the headers it gives, without the caller's credentials.
 */
async function uploadAttachment(
  opts: RunRemoteOptions,
  { path, name, size, mime, content }: Attachment,
  signal: AbortSignal,
  deps: HttpDeps & { writeStderr: (chunk: string) => void },
): Promise<string> {
  const failure = `Upload of ${path} failed`;
  /** A request that is only delayed is sent again: a 429 does not spend the single-use `url`. */
  const accepted = async (send: () => Promise<Response>): Promise<Response> => {
    for (let attempt = 1; ; attempt++) {
      const res = await send();
      if (res.ok) return res;
      const wait = res.status === 429 ? retryAfterMs(res) : undefined;
      if (wait === undefined || attempt >= UPLOAD_ATTEMPTS) {
        const body = await safeReadBody(res);
        throw new RemoteRunError(`${failure}: ${res.status} ${res.statusText}`, {
          status: res.status,
          body,
          hint: problemFields(body).detail,
        });
      }
      if (!opts.json) {
        deps.writeStderr(
          `warn: upload of ${path} delayed by the platform (will retry in ${Math.ceil(wait / 1000)}s)\n`,
        );
      }
      await sleepAbortable(wait, signal).catch(() => {});
      signal.throwIfAborted();
    }
  };
  try {
    const upload = await accepted(() =>
      timeoutFetch(deps, apiUrl(opts, "/api/uploads").toString(), {
        method: "POST",
        headers: platformHeaders(opts, { "Content-Type": "application/json" }),
        body: JSON.stringify({ name, size, mime }),
        signal,
      }),
    );
    const { uri, url, method, headers } = (await upload.json()) as {
      uri: string;
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    await accepted(() => deps.fetchImpl(url, { method, headers, body: content, signal }));
    return uri;
  } catch (err) {
    if (err instanceof RemoteRunError || signal.aborted) throw err;
    throw new Error(failure, { cause: err });
  }
}

async function triggerRun(
  opts: RunRemoteOptions,
  files: readonly string[],
  deps: HttpDeps,
): Promise<{ runId: string; warnings: LaunchItem[] }> {
  // Don't encode scope/name. They're already validated by `package-spec.ts`
  // as `@[a-z0-9-]+/[a-z0-9-]+`, and `encodeURIComponent("@acme")` produces
  // `%40acme` which the server route `:scope{@[^/]+}` rejects as 404 —
  // Hono's RegExpRouter matches against the raw (encoded) path. See the
  // matching comment in `bundle-fetch.ts:buildBundleUrl`.
  const url = apiUrl(opts, `/api/agents/${opts.scope}/${opts.name}/run`);
  if (opts.spec) url.searchParams.set("version", opts.spec);

  const body: Record<string, unknown> = {
    input: opts.input,
  };
  if (opts.message !== undefined || files.length > 0) {
    body.message = { text: opts.message, ...(files.length > 0 ? { files } : {}) };
  }
  if (opts.modelId != null) body.modelId = opts.modelId;
  if (opts.connectionOverrides) body.connection_overrides = opts.connectionOverrides;

  const headers = platformHeaders(opts, { "Content-Type": "application/json" });
  // ALWAYS attach an Idempotency-Key before the retry loop. Prefer the
  // caller's stable per-invocation key; when absent, mint a UUID that is
  // stable across THIS trigger's retries. Without a key a transient-5xx retry
  // could spawn a duplicate run if the first attempt actually landed
  // server-side; with it the server replays the cached response instead.
  const idempotencyKey = opts.idempotencyKey ?? `cli_${crypto.randomUUID()}`;
  headers.set("Idempotency-Key", idempotencyKey);

  // Retry on transient 5xx (502/503/504). The Idempotency-Key (always set
  // above) makes the retry safe — a partially-completed first
  // attempt that landed on the server replays the cached response on the
  // next try rather than spawning a duplicate run. We don't retry 4xx
  // (auth, not-found, validation), 408 (request timeout — surface to user),
  // or network-level errors (DNS / TLS) since those are typically not
  // transient on a CLI invocation.
  const retryDelaysMs = opts.transientRetryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS;
  let res!: Response;
  for (let attempt = 0; ; attempt++) {
    res = await timeoutFetch(deps, url.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    if (res.ok) break;
    const transient = res.status === 502 || res.status === 503 || res.status === 504;
    if (!transient || attempt >= retryDelaysMs.length) break;
    await sleep(retryDelaysMs[attempt]!);
  }

  if (!res.ok) {
    const detail = await safeReadBody(res);
    throw new RemoteRunError(`Trigger failed: ${res.status} ${res.statusText}`, {
      status: res.status,
      body: detail,
      hint:
        res.status === 401 || res.status === 403
          ? // Both scopes, because `--remote` is launch-then-poll: the trigger
            // needs `agents:run`, and the record poll reads `/api/runs/{id}`,
            // which enforces `runs:read`. A key narrowed to `agents:run` alone starts the run
            // and then 403s on every poll — the run bills, the caller never
            // sees the result — so naming only the first scope here sent
            // operators to mint exactly the credential that breaks.
            "Verify --api-key / `appstrate login` is current and has agents:run + runs:read permissions."
          : res.status === 404
            ? `Agent ${opts.scope}/${opts.name} not found on ${opts.instance}.`
            : refusalHint(detail),
    });
  }

  // The server's contract is `201` + the bare created run resource
  // (apps/api/src/routes/runs.ts → `c.json(row, 201)`, same DTO as
  // `GET /runs/:id`). We read *only* its `id` — falling back to alternate
  // keys (`{ runId }`, `{ run.id }`, …) would silently mask a contract
  // drift instead of failing fast at the boundary. The error body carries the unexpected payload
  // so the user can debug a server mismatch without re-running with
  // extra logging.
  const payload = (await res.json().catch(() => null)) as {
    id?: unknown;
    warnings?: unknown;
  } | null;
  if (!payload || typeof payload !== "object") {
    throw new RemoteRunError("Trigger returned a non-JSON response", {
      body: payload,
      hint: "The server should return the created run resource (`{ id: string, ... }`). Check the platform version on the pinned instance.",
    });
  }
  if (typeof payload.id !== "string" || payload.id.length === 0) {
    throw new RemoteRunError("Trigger response missing `id` string", {
      body: payload,
      hint: "Expected the created run resource (`{ id: string, ... }`). The platform may be incompatible with this CLI version.",
    });
  }
  return { runId: payload.id, warnings: parseLaunchItems(payload.warnings) };
}

async function fetchRunRecord(
  opts: RunRemoteOptions,
  runId: string,
  deps: HttpDeps,
): Promise<RemoteRunRecord> {
  const url = apiUrl(opts, `/api/runs/${encodeURIComponent(runId)}`);
  const res = await timeoutFetch(deps, url.toString(), { headers: platformHeaders(opts) });
  if (!res.ok) {
    const detail = await safeReadBody(res);
    throw new RemoteRunError(`GET /api/runs/${runId} failed: ${res.status}`, {
      status: res.status,
      body: detail,
    });
  }
  return (await res.json()) as RemoteRunRecord;
}

/**
 * One page of the run's transcript after `after`, as the API serves it (no signature). An entry
 * this CLI cannot read (a step type or a field from a newer platform) comes back as `entry:
 * undefined`, with its `id`, so the position still moves past it.
 */
async function fetchTranscriptPage(
  opts: RunRemoteOptions,
  runId: string,
  after: string | undefined,
  deps: HttpDeps,
): Promise<{
  entries: Array<{ id: string; entry: TranscriptEntryBody | undefined }>;
  hasMore: boolean;
}> {
  const url = apiUrl(opts, `/api/runs/${encodeURIComponent(runId)}/transcript`);
  url.searchParams.set("limit", String(TRANSCRIPT_PAGE_LIMIT));
  if (after !== undefined) url.searchParams.set("after", after);
  const res = await timeoutFetch(deps, url.toString(), { headers: platformHeaders(opts) });
  if (!res.ok) {
    const detail = await safeReadBody(res);
    const wait = res.status === 429 ? retryAfterMs(res) : undefined;
    throw new RemoteRunError(`GET /api/runs/${runId}/transcript failed: ${res.status}`, {
      status: res.status,
      body: detail,
      ...(wait !== undefined ? { retryAfterMs: wait } : {}),
    });
  }
  const page: unknown = await res.json();
  if (!isPlainObject(page) || !Array.isArray(page.data) || typeof page.hasMore !== "boolean") {
    throw new RemoteRunError(`GET /api/runs/${runId}/transcript answered an unreadable page`, {
      body: page,
    });
  }
  const entries = page.data.map((raw: unknown) => {
    const parsed = publicTranscriptEntrySchema.safeParse(raw);
    if (parsed.success) {
      // The position, the turn and a streamed assistant entry's `message` key belong to the served
      // entry: a local run's entry body carries none of them.
      const { id, turn_id: _turn, ...served } = parsed.data;
      if ("message" in served) {
        const { message: _key, ...entry } = served;
        return { id, entry };
      }
      return { id, entry: served };
    }
    if (isPlainObject(raw) && typeof raw.id === "string") return { id: raw.id, entry: undefined };
    throw new RemoteRunError(`GET /api/runs/${runId}/transcript answered an unreadable page`, {
      body: page,
    });
  });
  return { entries, hasMore: page.hasMore };
}

async function cancelRun(opts: RunRemoteOptions, runId: string, deps: HttpDeps): Promise<void> {
  const url = apiUrl(opts, `/api/runs/${encodeURIComponent(runId)}/cancel`);
  const res = await timeoutFetch(deps, url.toString(), {
    method: "POST",
    headers: platformHeaders(opts, { "Content-Type": "application/json" }),
    body: "{}",
  });
  // 409 not_cancellable is fine — the run already terminated by itself.
  if (!res.ok && res.status !== 409) {
    const detail = await safeReadBody(res);
    throw new RemoteRunError(`Cancel failed: ${res.status}`, { status: res.status, body: detail });
  }
}

async function timeoutFetch(deps: HttpDeps, input: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.requestTimeoutMs);
  const signal = init.signal ? AbortSignal.any([ctrl.signal, init.signal]) : ctrl.signal;
  try {
    return await deps.fetchImpl(input, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}

async function safeReadBody(res: Response): Promise<unknown> {
  try {
    const ct = res.headers.get("Content-Type") ?? "";
    if (ct.includes("application/json") || ct.includes("application/problem+json")) {
      return await res.json();
    }
    return await res.text();
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Synthesize the trailing `appstrate.metric` event from the run record's
 * `token_usage` + `cost` fields. The platform absorbs the live
 * `appstrate.metric` events at ingestion time (they update `runs.*`
 * directly), so without this synthesis the user would lose the
 * `∑ tokens in=… out=… $cost` line at the end of every remote run,
 * breaking parity with the local path.
 *
 * Returns `null` when the record carries neither usage nor cost (e.g.
 * a tool-only run with no LLM traffic) so we don't render a misleading
 * `$0.0000` line.
 */
function buildMetricEvent(record: RemoteRunRecord): RunEvent | null {
  const usage = record.token_usage;
  const cost = record.cost ?? null;
  const hasUsage =
    usage != null && ((usage.input_tokens ?? 0) > 0 || (usage.output_tokens ?? 0) > 0);
  if (!hasUsage && cost == null) return null;
  const completedAt = record.completed_at ? Date.parse(record.completed_at) : NaN;
  return {
    type: "appstrate.metric",
    timestamp: Number.isFinite(completedAt) ? completedAt : Date.now(),
    runId: record.id,
    ...(hasUsage ? { usage } : {}),
    ...(cost != null ? { cost } : {}),
    ...(record.duration != null ? { durationMs: record.duration } : {}),
  };
}

/** A transcript that stops short is no success: the caller would act on a partial record. */
function remoteExitCode(status: TerminalRunStatus, transcriptComplete: boolean): number {
  if (status === "input_required") return EXIT_INPUT_REQUIRED;
  return status === "success" && transcriptComplete ? 0 : 1;
}

/**
 * Reconstruct a {@link RunResult} from the run record + terminal status,
 * matching the shape `EventSink.finalize` consumes locally. `usage` is
 * reconstructed from the run row when present and otherwise explicit zero.
 * `output` carries `runs.result` (the AFPS `output()` value),
 * matching `RunResult.output`. The status is mapped one-to-one.
 */
function buildRunResultPayload(
  record: RemoteRunRecord,
  status: TerminalRunStatus,
): TerminalRunResult {
  const storedResult = isPlainObject(record.result) ? record.result : null;
  const result: TerminalRunResult = {
    output: storedResult && "output" in storedResult ? storedResult.output : null,
    status,
  };
  if (record.error) {
    result.error = { code: "remote_run_error", message: record.error };
  }
  if (record.duration != null) result.durationMs = record.duration;
  if (record.cost != null) result.cost = record.cost;
  // As stored (cache counters, tier bands), the two required counters zeroed when absent.
  const u = record.token_usage;
  result.usage = { ...u, input_tokens: u?.input_tokens ?? 0, output_tokens: u?.output_tokens ?? 0 };
  return result;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      // Resolve immediately on an already-aborted signal — the caller's
      // next loop iteration runs the terminal-status check.
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
