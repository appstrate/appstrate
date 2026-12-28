// SPDX-License-Identifier: Apache-2.0

/** Whether a model provider's reply says that the account's quota is exhausted, and until when. */

import { retryAfterSeconds } from "./retry-after.ts";
import { asRecordOrNull } from "./safe-json.ts";

/** What an exhausted quota stops: every model of the connection, or the one that was called. */
export type QuotaScope = "connection" | "model";

export interface ExhaustedQuota {
  /** When the provider serves again, in epoch milliseconds: always later than the reply. */
  until: number;
  scope: QuotaScope;
}

/** The codes by which providers name an exhausted quota, credit or spend limit. */
export const QUOTA_ERROR_CODES: ReadonlyMap<string, QuotaScope> = new Map([
  ["insufficient_quota", "connection"],
  ["credit_balance_exhausted", "connection"],
  ["billing_not_active", "connection"],
  ["billing_error", "connection"],
  ["organization_spend_limit_exceeded", "connection"],
  ["project_spend_limit_exceeded", "connection"],
  ["api_key_spend_limit_exceeded", "connection"],
  ["organization_usage_limit_exceeded", "connection"],
  ["enforced_spend_limit_reached", "connection"],
  ["subscription_sharing_usage_limit_exceeded", "connection"],
  ["subscription_sharing_workplace_individual_usage_limit_exceeded", "connection"],
  ["usage_limit_reached", "model"],
  ["usage_not_included", "model"],
  ["quota_exceeded", "model"],
]);

/** The windows of a Claude subscription that every model shares. */
const ACCOUNT_WINDOWS = new Set(["five_hour", "seven_day"]);

/** The agent SDK waits out a shorter delay by itself. */
const TRANSIENT_WAIT_SECONDS = 60;
const DEFAULT_WAIT_SECONDS = 3_600;
/** A later date (a monthly spend limit's) is checked again after a week. */
const MAX_WAIT_SECONDS = 7 * 86_400;

/**
 * What the `error` object of a provider's body says is exhausted, or null when it names no
 * exhausted quota. Read from its structured fields only, never from its prose.
 */
export function namedQuotaScope(error: unknown): QuotaScope | null {
  const fields = asRecordOrNull(error);
  if (!fields) return null;
  const codes = [fields.code, fields.type, asRecordOrNull(fields.details)?.error_code];
  const scopes = codes.map((code) =>
    typeof code === "string" ? QUOTA_ERROR_CODES.get(code) : undefined,
  );
  if (scopes.includes("connection")) return "connection";
  return scopes.includes("model") || namesGoogleDailyQuota(fields) ? "model" : null;
}

/** Google gives one code to a throttle and to a daily quota: only the violated quota's id differs. */
function namesGoogleDailyQuota(error: Record<string, unknown>): boolean {
  if (error.status !== "RESOURCE_EXHAUSTED" || !Array.isArray(error.details)) return false;
  return error.details.map(asRecordOrNull).some((detail) => {
    if (detail?.["@type"] !== "type.googleapis.com/google.rpc.QuotaFailure") return false;
    const { violations } = detail;
    return (
      Array.isArray(violations) &&
      violations.some((violation) => {
        const quotaId = asRecordOrNull(violation)?.quotaId;
        return typeof quotaId === "string" && quotaId.includes("PerDay");
      })
    );
  });
}

/** The wait a reply announces, in seconds; undefined when it gives none, or a time already past. */
function announcedWait(headers: Headers, error: unknown, now: number): number | undefined {
  const header = retryAfterSeconds(headers.get("retry-after"), now, MAX_WAIT_SECONDS);
  if (header) return header;
  const resetsAt = asRecordOrNull(error)?.resets_at;
  if (typeof resetsAt !== "number") return undefined;
  const wait = Math.ceil(resetsAt - now / 1000);
  return wait > 0 ? Math.min(wait, MAX_WAIT_SECONDS) : undefined;
}

/**
 * The exhausted quota a reply reports, or null. A 429 reports one when it names it or announces a
 * wait of more than a minute; any other is a throttle that passes by itself. `body` is the parsed
 * error body, undefined when there is none. `x-should-retry` is not read: an exhausted Claude
 * subscription answers `true`.
 */
export function readExhaustedQuota(
  reply: { status: number; headers: Headers; body: unknown },
  now: number = Date.now(),
): ExhaustedQuota | null {
  const { status, headers } = reply;
  if (status !== 402 && status !== 429) return null;
  const error = asRecordOrNull(reply.body)?.error;
  const named = namedQuotaScope(error);
  const wait = announcedWait(headers, error, now);
  if (status === 429 && !named && (wait === undefined || wait <= TRANSIENT_WAIT_SECONDS)) {
    return null;
  }
  const window = headers.get("anthropic-ratelimit-unified-representative-claim");
  const wholeConnection =
    status === 402 || named === "connection" || (window !== null && ACCOUNT_WINDOWS.has(window));
  return {
    until: now + (wait ?? DEFAULT_WAIT_SECONDS) * 1000,
    scope: wholeConnection ? "connection" : "model",
  };
}
