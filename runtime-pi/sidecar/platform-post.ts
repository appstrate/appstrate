// SPDX-License-Identifier: Apache-2.0

/**
 * The one POST path from the sidecar to the platform's `/internal/*` routes: URL join, run token,
 * a per-attempt timeout bounded by an optional overall deadline, and retries on a transport failure
 * or a retryable status (5xx, 429) with exponential backoff. A retry never starts, and a pause
 * never runs, past the deadline.
 */

import {
  computeBackoffDelayMs,
  isRetryableHttpStatus,
  type BackoffOptions,
} from "@appstrate/afps-shared/backoff";

/** `base` + `path`, whatever trailing slash `base` carries; `path` starts with `/`. */
export function platformUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

export interface PlatformPostOptions {
  platformApiUrl: string;
  runToken: string;
  fetchFn?: typeof fetch;
  /** Path under the platform URL, query included (`/internal/...`). */
  path: string;
  /** Sent as `application/json`; omitted for a bodyless POST. */
  body?: string;
  /** Retries after the first attempt (default 0). Only a POST the platform treats as idempotent may retry. */
  retries?: number;
  /** Pause before retry `n` (1-based). Defaults to `computeBackoffDelayMs(n, backoff)`; tests inject zero. */
  retryDelayMs?: (retry: number) => number;
  backoff?: BackoffOptions;
  /** Bound of one attempt. */
  attemptTimeoutMs?: number;
  /**
   * The overall deadline, read at the start of each attempt and of each pause (it can start while
   * a POST is in flight). Once aborted, no further attempt is made.
   */
  deadline?: () => AbortSignal | undefined;
}

const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, capMs: 2_000 };

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * POSTs to the platform. Resolves with the final response, whatever its status (a retryable status
 * once the retries or the deadline are spent included); rejects with the last transport error.
 */
export async function postToPlatform(opts: PlatformPostOptions): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const retries = opts.retries ?? 0;
  const delayMs =
    opts.retryDelayMs ??
    ((retry: number) => computeBackoffDelayMs(retry, opts.backoff ?? DEFAULT_BACKOFF));
  const url = platformUrl(opts.platformApiUrl, opts.path);
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.runToken}` };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    const deadline = opts.deadline?.();
    const signals = [
      ...(opts.attemptTimeoutMs !== undefined ? [AbortSignal.timeout(opts.attemptTimeoutMs)] : []),
      ...(deadline ? [deadline] : []),
    ];
    const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    let failure: { res: Response } | { err: unknown };
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        ...(signal ? { signal } : {}),
      });
      if (!isRetryableHttpStatus(res.status)) return res;
      failure = { res };
    } catch (err) {
      failure = { err };
    }
    const settle = (): Response => {
      if ("res" in failure) return failure.res;
      throw failure.err;
    };
    // The deadline of this attempt counts even if its owner has cleared it since.
    const ended = () => deadline?.aborted === true || opts.deadline?.()?.aborted === true;
    if (attempt >= retries || ended()) return settle();
    await pause(delayMs(attempt + 1), deadline ?? opts.deadline?.());
    // The deadline ended the pause, or passed during it: the last outcome stands.
    if (ended()) return settle();
    if ("res" in failure) await failure.res.body?.cancel().catch(() => {});
  }
}
