// SPDX-License-Identifier: Apache-2.0

const RETRY_AFTER_MAX_SECONDS = 86_400;

/** RFC 9110 §10.2.3 `Retry-After` (delay-seconds or IMF-fixdate) in whole seconds, at most a day. */
export function retryAfterSeconds(
  header: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  const value = header?.trim() ?? "";
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)
      ? Math.max(0, Math.ceil((Date.parse(value) - now) / 1000))
      : NaN;
  return Number.isNaN(seconds) ? undefined : Math.min(seconds, RETRY_AFTER_MAX_SECONDS);
}
