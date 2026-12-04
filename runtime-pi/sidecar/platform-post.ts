// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's POST path to the platform's `/internal/*` routes: run token, per-attempt timeout,
 * optional overall deadline, and retries (transport error, 5xx, 429) with exponential backoff.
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
  /** Retries after the first attempt (default 0); only for a POST the platform treats as idempotent. */
  retries?: number;
  /** Pause between retries; without it a retry is immediate. */
  backoff?: BackoffOptions;
  /** Pause before retry `n` (1-based); overrides `backoff` (tests inject zero). */
  retryDelayMs?: (retry: number) => number;
  /** Bound of one attempt. */
  attemptTimeoutMs?: number;
  /** Overall deadline, read per attempt and per pause; once aborted, no further attempt is made. */
  deadline?: () => AbortSignal | undefined;
}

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

/** Resolves with the final response whatever its status; rejects with the last transport error. */
export async function postToPlatform(opts: PlatformPostOptions): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const retries = opts.retries ?? 0;
  const { backoff } = opts;
  const delayMs =
    opts.retryDelayMs ?? ((retry: number) => (backoff ? computeBackoffDelayMs(retry, backoff) : 0));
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
    // This attempt's deadline counts even if its owner has cleared it since.
    const ended = () => deadline?.aborted === true || opts.deadline?.()?.aborted === true;
    if (attempt >= retries || ended()) return settle();
    await pause(delayMs(attempt + 1), deadline ?? opts.deadline?.());
    if (ended()) return settle();
    if ("res" in failure) await failure.res.body?.cancel().catch(() => {});
  }
}
