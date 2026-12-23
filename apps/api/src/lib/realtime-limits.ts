// SPDX-License-Identifier: Apache-2.0

/**
 * Concurrent realtime streams one principal may hold on one process, across every stream kind and
 * with the answers of the Responses API that follow a run: a user's sessions together, or one API
 * key (the identity of the rate limits and of `run-wait`).
 * Sized for about ten open tabs of one user. Every tab holds two (the change feed and the
 * organization stream); Studio adds one for a run page open while it runs; the chat adds the
 * conversation's transcript, one per unfolded run in flight and one per connect card still
 * waiting. A busy chat tab therefore holds five or six, ten of them about sixty. A
 * refusal is not silent: every client retries a `429` after its `Retry-After`. A leaf, so the
 * OpenAPI spec can interpolate it.
 */
export const MAX_STREAMS_PER_PRINCIPAL = 64;

/** The SSE `retry:` sent on open is drawn from this range, in milliseconds. */
export const RECONNECT_RETRY_MS = { min: 1_000, max: 5_000 } as const;
