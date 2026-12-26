// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { namedQuotaScope, readExhaustedQuota } from "../src/model-quota.ts";

const NOW = Date.parse("2026-01-01T00:00:00Z");
const NOW_S = NOW / 1000;
const HOUR_S = 3600;
const WEEK_S = 7 * 24 * HOUR_S;

/** `[headers, error, status]` of a reply; the status defaults to 429. */
type Reply = [headers: Record<string, string>, error?: unknown, status?: number];

function read([headers, error, status = 429]: Reply) {
  const body = error === undefined ? undefined : { error };
  return readExhaustedQuota({ status, headers: new Headers(headers), body }, NOW);
}

const claudeSubscription = (claim: string): Reply => [
  {
    "retry-after": "97879",
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": claim,
    "anthropic-ratelimit-unified-reset": String(NOW_S + 97_879),
    "x-should-retry": "true",
  },
  { type: "rate_limit_error", message: "This request would exceed your account's rate limit." },
];

const google = (quotaId: string, retryDelay = "36s"): Reply => [
  {},
  {
    code: 429,
    message: "You exceeded your current quota, please check your plan and billing details.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [
          { quotaMetric: "generativelanguage.googleapis.com/generate_requests", quotaId },
        ],
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
    ],
  },
];

describe("readExhaustedQuota", () => {
  it.each<[string, Reply, waitSeconds: number, "connection" | "model"]>([
    ["a Claude weekly window", claudeSubscription("seven_day"), 97_879, "connection"],
    ["a Claude five-hour window", claudeSubscription("five_hour"), 97_879, "connection"],
    ["a Claude window of one model", claudeSubscription("seven_day_opus"), 97_879, "model"],
    [
      "a ChatGPT subscription and its reset time",
      [{}, { type: "usage_limit_reached", plan_type: "plus", resets_at: NOW_S + 5 * HOUR_S }],
      5 * HOUR_S,
      "model",
    ],
    [
      "a reset time of the body, with no quota code",
      [{}, { type: "rate_limit_error", resets_at: NOW_S + 61 }],
      61,
      "model",
    ],
    [
      "OpenAI's exhausted credit",
      [{}, { type: "insufficient_quota", code: "insufficient_quota" }],
      HOUR_S,
      "connection",
    ],
    [
      "an OpenAI spend limit",
      [{}, { type: "invalid_request_error", code: "project_spend_limit_exceeded" }],
      HOUR_S,
      "connection",
    ],
    [
      "Anthropic's enforced spend limit",
      [{}, { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } }],
      HOUR_S,
      "connection",
    ],
    ["a 402 with a body", [{}, { type: "billing_error" }, 402], HOUR_S, "connection"],
    ["a 402 with no body", [{}, undefined, 402], HOUR_S, "connection"],
    ["a 402 and its short wait", [{ "retry-after": "30" }, undefined, 402], 30, "connection"],
    [
      "Google's daily quota, whose retry delay is no reset time",
      google("GenerateRequestsPerDayPerProjectPerModel-FreeTier"),
      HOUR_S,
      "model",
    ],
    [
      "a wait over a minute, with no quota code",
      [{ "retry-after": "61" }, { type: "rate_limit_error" }],
      61,
      "model",
    ],
    [
      "a wait given as a date",
      [{ "retry-after": "Thu, 01 Jan 2026 02:00:00 GMT" }],
      2 * HOUR_S,
      "model",
    ],
    ["a wait of more than a day", [{ "retry-after": String(3 * 86_400) }], 3 * 86_400, "model"],
    ["a header past the cap", [{ "retry-after": "9".repeat(400) }], WEEK_S, "model"],
    [
      "a reset time in milliseconds, capped",
      [{}, { type: "usage_limit_reached", resets_at: NOW + 1000 }],
      WEEK_S,
      "model",
    ],
    [
      "a reset time already past",
      [{}, { type: "usage_limit_reached", resets_at: NOW_S - 10 }],
      HOUR_S,
      "model",
    ],
    [
      "a zero wait, then the body's reset time",
      [{ "retry-after": "0" }, { code: "usage_limit_reached", resets_at: NOW_S + 90 }],
      90,
      "model",
    ],
    [
      "a date already past",
      [{ "retry-after": "Wed, 31 Dec 2025 00:00:00 GMT" }, { code: "insufficient_quota" }],
      HOUR_S,
      "connection",
    ],
    [
      "values that are not a time",
      [{ "retry-after": "soon" }, { code: "quota_exceeded", resets_at: "tomorrow" }],
      HOUR_S,
      "model",
    ],
  ])("reads %s", (_, reply, waitSeconds, scope) => {
    expect(read(reply)).toEqual({ until: NOW + waitSeconds * 1000, scope });
  });

  it.each<[string, Reply]>([
    ["a short wait", [{ "retry-after": "60" }, { type: "rate_limit_error" }]],
    ["no wait at all", [{}, { type: "rate_limit_error" }]],
    ["no body", [{}]],
    ["`x-should-retry: false`", [{ "x-should-retry": "false" }, { type: "rate_limit_error" }]],
    [
      "a short wait on a subscription window",
      [{ "retry-after": "5", "anthropic-ratelimit-unified-representative-claim": "five_hour" }],
    ],
    ["Google's per-minute quota", google("GenerateRequestsPerMinutePerProjectPerModel")],
    ["a code named in prose only", [{}, { message: "insufficient_quota: usage_limit_reached" }]],
    ["an unknown code", [{}, { code: "constructor", type: "tokens" }]],
    ["an error that is a string", [{}, "insufficient_quota"]],
    ["a long wait on a 503", [{ "retry-after": "7200" }, undefined, 503]],
    ["a quota code on a 400", [{}, { code: "insufficient_quota" }, 400]],
  ])("reads nothing from %s", (_, reply) => {
    expect(read(reply)).toBeNull();
  });
});

describe("namedQuotaScope", () => {
  it.each([
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
  ])(
    "reads the limit of a ChatGPT subscription shared with the API as the connection's: %s",
    (code) => {
      expect(namedQuotaScope({ type: "x", code })).toBe("connection");
    },
  );

  it("prefers the account-wide code when an error names two", () => {
    expect(namedQuotaScope({ type: "quota_exceeded", code: "billing_not_active" })).toBe(
      "connection",
    );
  });
});
