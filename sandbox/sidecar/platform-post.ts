// SPDX-License-Identifier: Apache-2.0

/**
 * The sidecar's POST path to the platform's `/internal/*` routes: run token, per-attempt timeout,
 * optional overall deadline, and retries (transport error or 5xx) with jittered exponential
 * backoff. A 429 is returned at once, never retried: the platform's window for it is a minute,
 * longer than any of these callers' budgets, so a retry would fail and spend the budget.
 */

import { computeBackoffDelayMs, type BackoffOptions } from "@appstrate/afps-shared/backoff";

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
  /**
   * Retries after the first attempt, with the pauses between them (none by default); only for a
   * POST the platform treats as idempotent.
   */
  retry?: { count: number; backoff: BackoffOptions };
  /** Bound of one attempt. */
  attemptTimeoutMs?: number;
  /** Overall deadline, read at the start of each attempt; once aborted, no further attempt is made. */
  deadline?: () => AbortSignal | undefined;
}

/** Resolves with the final response whatever its status; rejects with the last transport error. */
export async function postToPlatform(opts: PlatformPostOptions): Promise<Response> {
  const fetchFn = opts.fetchFn ?? fetch;
  const retry = opts.retry ?? { count: 0, backoff: { baseMs: 0, capMs: 0 } };
  const url = platformUrl(opts.platformApiUrl, opts.path);
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.runToken}` };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  for (let attempt = 0; ; attempt++) {
    // Held for the whole attempt: its owner may clear it meanwhile, an aborted one still counts.
    const deadline = opts.deadline?.();
    const signals = [
      opts.attemptTimeoutMs !== undefined ? AbortSignal.timeout(opts.attemptTimeoutMs) : undefined,
      deadline,
    ].filter((s): s is AbortSignal => s !== undefined);
    let res: Response | undefined;
    let error: unknown;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        ...(signals.length > 0 ? { signal: AbortSignal.any(signals) } : {}),
      });
      if (res.status < 500) return res;
    } catch (err) {
      error = err;
    }
    const settle = (): Response => {
      if (res) return res;
      throw error;
    };
    if (attempt >= retry.count || deadline?.aborted) return settle();
    await res?.body?.cancel().catch(() => {});
    const pause = AbortSignal.any([
      AbortSignal.timeout(computeBackoffDelayMs(attempt + 1, retry.backoff)),
      ...(deadline ? [deadline] : []),
    ]);
    // An already-aborted signal fires no event.
    if (!pause.aborted) {
      await new Promise((resolve) => pause.addEventListener("abort", resolve, { once: true }));
    }
    if (deadline?.aborted) return settle();
  }
}
