// SPDX-License-Identifier: Apache-2.0

/**
 * DRIFT guard over the two classifiers that judge one model failure.
 *
 * The agent SDK's `isRetryableAssistantError` decides whether its own in-turn
 * retry loop tries again. Appstrate's `classifyModelError` decides what the
 * user is told and whether a retry is offered. The two answer different
 * questions — by the time a human reads the error the SDK's loop has already
 * finished, and a user retry starts a NEW turn — which is why the vendor
 * verdict is NOT a runtime input to the platform's classifier, and why the two
 * are NOT required to agree. The last corpus entry below is a standing example
 * of a disagreement that is correct on both sides.
 *
 * What this file pins, per corpus entry, is each rule set's answer read side by
 * side: the vendor's retry verdict and Appstrate's category. Neither is
 * structurally anchored to the other — two independent pattern lists, in two
 * repos, moving on two release cadences — so without this test a
 * `@earendil-works/pi-ai` bump could move a pattern from one list to the other
 * and no test anywhere would fail. This makes the vendor's move loud at the
 * moment it lands, so the disagreements we accept stay deliberate instead of
 * going silent. It does NOT prove the two agree.
 *
 * The corpus is real provider failure text — plus the one string the platform
 * manufactures itself — not synthetic strings, because both classifiers are
 * substring matchers and only real wording exercises the overlaps that actually
 * bite.
 *
 * IF THIS TEST FAILS, nothing here is wrong — the VENDOR moved. Read the
 * failure message, then reconcile deliberately: either Appstrate's rules in
 * `packages/core/src/model-error.ts` follow the vendor, or the corpus entry
 * records a disagreement we accept and says why.
 */

import { describe, expect, it } from "bun:test";
import {
  classifyModelError,
  describeModelFailure,
  type ModelErrorCategory,
  type ModelErrorReason,
} from "@appstrate/core/model-error";
import { syntheticAliasClassifierMessage } from "@appstrate/core/model-swap";
// Straight from the vendor, not through `src/pi-sdk.ts`. The barrel's header is
// explicit that nothing test-only belongs in it — two re-exports were removed
// from it for exactly that reason — and its `no-restricted-imports` guard never
// covered `packages/*/test/**`. Nothing in production consults this predicate,
// so a barrel member would have been a dead export whose only reader is this
// file.
import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { buildPiModel } from "../src/pi-model.ts";

/**
 * The vendor's verdict on a bare error string. It takes a whole
 * `AssistantMessage` and reads exactly two fields off it (`stopReason`,
 * `errorMessage`), which is all a corpus entry has.
 */
function vendorRetryable(message: string): boolean {
  return isRetryableAssistantError({
    stopReason: "error",
    errorMessage: message,
  } as AssistantMessage);
}

interface Case {
  /** What a provider actually returns. */
  name: string;
  message: string;
  status?: number;
  category: ModelErrorCategory;
  /** What the SDK's retry loop does with it today. */
  vendorRetryable: boolean;
}

const CORPUS: Case[] = [
  {
    name: "OpenAI 429 with an exhausted account (the case that motivated all this)",
    message:
      "429 You exceeded your current quota, please check your plan and billing details. " +
      '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota",' +
      '"code":"insufficient_quota"}}',
    // Not `rate_limited`, even though it IS a 429: the wording names an account
    // the provider will not serve, and that is the actionable half.
    category: "credential_unavailable",
    // The SDK's non-retryable list wins over its own "429" retryable pattern.
    vendorRetryable: false,
  },
  {
    name: "Gemini 503 UNAVAILABLE under load",
    message:
      "[503 Service Unavailable] The model is overloaded because of high demand. " +
      "Please try again later. status: UNAVAILABLE",
    category: "upstream_unavailable",
    vendorRetryable: true,
  },
  {
    name: "OpenAI 401 with a bad key",
    message:
      "401 Incorrect API key provided: sk-***. You can find your API key at " +
      "https://platform.openai.com/account/api-keys.",
    category: "credential_unavailable",
    vendorRetryable: false,
  },
  {
    name: "bare transport failure (undici)",
    message: "fetch failed",
    category: "unknown",
    vendorRetryable: true,
  },
  {
    name: "context overflow",
    message:
      "This model's maximum context length is 128000 tokens. However, your messages " +
      "resulted in 131072 tokens. Please reduce the length of the messages.",
    status: 400,
    category: "invalid_request",
    vendorRetryable: false,
  },
  {
    // Not provider text: the sidecar manufactures this for EVERY failure on an
    // aliased model (`syntheticAliasClassifierMessage`,
    // `packages/core/src/model-swap.ts`) so no provider name leaks to the agent
    // — which means it reaches both classifiers exactly like real provider
    // text, and belongs in the corpus. The alias is NOT in it: both classifiers
    // are substring matchers and an alias is org-controlled text, so an alias
    // like `gpt-500-fast` would otherwise pick this entry's verdict.
    name: 'platform-manufactured alias error, no status ("Upstream model error")',
    message: "Upstream model error",
    category: "upstream_unavailable",
    // The two verdicts differ HERE, and both are right: the SDK finds no
    // retryable pattern in this deliberately neutral prose and stops trying
    // within the turn, while Appstrate reads "upstream" and offers the user a
    // fresh attempt — a NEW turn, not the one the SDK gave up on. Adding a
    // status hint (`, status 503`) flips the vendor to true; the platform's
    // category is unchanged either way.
    vendorRetryable: false,
  },
];

describe("model-error classification stays pinned against the agent SDK", () => {
  it("has a corpus (positive control — an empty one passes vacuously)", () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(5);
  });

  for (const entry of CORPUS) {
    it(`pins both verdicts for: ${entry.name}`, () => {
      const vendor = vendorRetryable(entry.message);
      expect(
        vendor,
        `The agent SDK's retry verdict for this provider text moved: expected ` +
          `${entry.vendorRetryable}, got ${vendor}. A @earendil-works/pi-ai bump ` +
          `changed NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN or ` +
          `RETRYABLE_PROVIDER_ERROR_PATTERN (dist/utils/retry.js). The engine now ` +
          `retries this failure differently than it did, so Appstrate's rules in ` +
          `packages/core/src/model-error.ts must be re-reconciled against it — ` +
          `do not just update this number.\n  ${entry.message}`,
      ).toBe(entry.vendorRetryable);

      const classified = classifyModelError({
        message: entry.message,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
      });
      expect(classified.category).toBe(entry.category);
    });
  }
});

/** What Pi reports of a request to `[apiShape, piProvider]` that is answered by `respond`. */
function reportedBy(
  [apiShape, piProvider]: readonly [string, string],
  respond: () => Response,
  options: { apiKey?: string; maxRetries?: number } = {},
): Promise<AssistantMessage> {
  const fetch: typeof globalThis.fetch = Object.assign(async () => respond(), { preconnect() {} });
  return streamSimple(
    buildPiModel({ id: "m-1", dialect: null, apiShape, piProvider, baseUrl: "http://127.0.0.1:1" }),
    { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
    { apiKey: "not-a-key", maxRetries: 0, transport: "sse", ...options, fetch },
  ).result();
}

/**
 * Google's refusals, in the text Pi really gives each one: its client words the same body in three
 * ways, by how the answer came. The bodies are Google's own.
 */
describe("a Gemini refusal, as Pi reports it", () => {
  const refusal = (code: number, status: string, message: string, detail: object) => ({
    body: { error: { code, message, status, details: [detail] } },
    code,
    message,
  });
  const THROTTLE = refusal(
    429,
    "RESOURCE_EXHAUSTED",
    "You exceeded your current quota, please check your plan and billing details. For more " +
      "information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n" +
      "* Quota exceeded for metric: " +
      "generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, " +
      "model: gemini-2.5-flash\nPlease retry in 45.2s.",
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" },
  );
  const REFUSED_KEY = refusal(
    400,
    "INVALID_ARGUMENT",
    "API key not valid. Please pass a valid API key.",
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
  );

  type Refusal = typeof THROTTLE;
  const answer = ({ body, code }: Refusal, contentType: string) =>
    new Response(JSON.stringify(body, null, 2), {
      status: code,
      headers: { "content-type": contentType },
    });
  const FORMS: Array<{ form: string; text: RegExp; respond: (refusal: Refusal) => Response }> = [
    {
      // What Google's streaming endpoint answers: its client nests the body it did not parse.
      form: "a refused request, typed as the stream it asked for",
      text: /^\{"error":\{"message":"\{\\n/,
      respond: (refused) => answer(refused, "text/event-stream"),
    },
    {
      form: "a refused request, typed as JSON",
      text: /^\{"error":\{"code":/,
      respond: (refused) => answer(refused, "application/json; charset=UTF-8"),
    },
    {
      form: "an error inside a started stream",
      text: /^got status: [A-Z_]+\. \{"error":\{"code":/,
      respond: ({ body }) =>
        new Response(`data: ${JSON.stringify(body)}\r\n\r\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    },
  ];

  const reported = (response: Response) =>
    reportedBy(["google-generative-ai", "google"], () => response);

  const CASES: Array<[string, Refusal, ModelErrorCategory]> = [
    // Pi reads the wording ("billing") and gives up within the turn, though `RetryInfo` says when
    // to try again; the platform offers the user a retry.
    ["a per-minute limit", THROTTLE, "rate_limited"],
    ["a refused key", REFUSED_KEY, "credential_unavailable"],
  ];

  for (const { form, text, respond } of FORMS) {
    for (const [name, refused, category] of CASES) {
      it(`keeps the verdict, status and sentence of ${name}: ${form}`, async () => {
        const failed = await reported(respond(refused));
        const message = failed.errorMessage!;
        expect(message).toMatch(text);
        // What a run persists of its failed call (`runs.model_error_*`).
        expect(describeModelFailure(message)).toEqual({
          category,
          retryable: category === "rate_limited",
          status: refused.code,
          providerMessage: refused.message,
        });
        expect(classifyModelError({ message }).category).toBe(category);
        expect(isRetryableAssistantError(failed)).toBe(false);
      });
    }
  }
});

/**
 * An exhausted quota, in the text Pi really gives it on each wire. The reason is read from what
 * survives there: a code, a 402, or one of Pi's own sentences. A bump that rewords one fails here.
 */
describe("an exhausted quota, as Pi reports it", () => {
  const ANTHROPIC = ["anthropic-messages", "anthropic"] as const;
  const COMPLETIONS = ["openai-completions", "openai"] as const;
  const RESPONSES = ["openai-responses", "openai"] as const;
  const CHATGPT = ["openai-codex-responses", "openai-codex"] as const;
  const GOOGLE = ["google-generative-ai", "google"] as const;

  const answer = (status: number, error: object, headers: Record<string, string> = {}) =>
    Response.json({ error }, { status, headers });
  const event = (data: object) =>
    new Response(`data: ${JSON.stringify(data)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  const claim = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
  // Pi reads the ChatGPT account from the token.
  const chatGptToken = `${claim({})}.${claim({ "https://api.openai.com/auth": { chatgpt_account_id: "a" } })}.s`;
  const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;

  const LONG_WAIT = { "retry-after": "97879", "x-should-retry": "true" };
  const CLAUDE = { type: "rate_limit_error", message: "Try again later." };
  const OPENAI = { message: "No.", type: "insufficient_quota", code: "insufficient_quota" };
  const googleQuota = (quotaId: string) => ({
    code: 429,
    message: "You exceeded your current quota.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId }] },
    ],
  });

  interface QuotaCase {
    name: string;
    wire: readonly [string, string];
    respond: () => Response;
    /** Retries inside one request, which the platform's sessions leave at none. */
    maxRetries?: number;
    text: RegExp;
    category: ModelErrorCategory;
    reason?: ModelErrorReason;
  }
  const reason = "quota_exhausted";
  const CASES: QuotaCase[] = [
    {
      name: "Claude's billing refusal",
      wire: ANTHROPIC,
      respond: () => answer(402, { type: "billing_error", message: "No credit." }),
      text: /^402 \{"error":\{"type":"billing_error"/,
      category: "credential_unavailable",
      reason,
    },
    {
      // The wait is in a header, which Pi's text drops: `tellingExhaustedQuota` adds it.
      name: "an exhausted Claude subscription, without a retry",
      wire: ANTHROPIC,
      respond: () => answer(429, CLAUDE, LONG_WAIT),
      text: /^429 \{"error":\{"type":"rate_limit_error"/,
      category: "rate_limited",
    },
    {
      name: "an exhausted Claude subscription, with retries",
      wire: ANTHROPIC,
      respond: () => answer(429, CLAUDE, LONG_WAIT),
      maxRetries: 1,
      text: /^Server requested 97879s retry delay \(max: 60s\)\. 429 \{"error":/,
      category: "rate_limited",
      reason,
    },
    {
      name: "OpenAI's completions",
      wire: COMPLETIONS,
      respond: () => answer(429, OPENAI),
      text: /^429: \{"message":/,
      category: "rate_limited",
      reason,
    },
    {
      name: "a 402 of a completions gateway",
      wire: COMPLETIONS,
      respond: () => answer(402, { message: "No credit.", code: 402 }),
      text: /^402: \{"message":/,
      category: "credential_unavailable",
      reason,
    },
    {
      name: "a throttle of OpenAI's completions",
      wire: COMPLETIONS,
      respond: () => answer(429, { message: "Slow down.", code: "rate_limit_exceeded" }),
      text: /^429: \{"message":/,
      category: "rate_limited",
    },
    {
      name: "OpenAI's responses",
      wire: RESPONSES,
      respond: () => answer(429, OPENAI),
      text: /^OpenAI API error \(429\): \{"message":/,
      category: "rate_limited",
      reason,
    },
    {
      name: "OpenAI's responses, once streaming",
      wire: RESPONSES,
      respond: () =>
        event({ type: "response.failed", response: { status: "failed", error: OPENAI } }),
      text: /^insufficient_quota: No\.$/,
      category: "unknown",
      reason,
    },
    {
      name: "an error event of OpenAI's responses",
      wire: RESPONSES,
      respond: () => event({ ...OPENAI, type: "error" }),
      text: /^Error Code insufficient_quota: No\.$/,
      category: "unknown",
      reason,
    },
    {
      name: "ChatGPT's usage limit, which gives its reset",
      wire: CHATGPT,
      respond: () =>
        answer(429, { type: "usage_limit_reached", plan_type: "plus", resets_at: inSeconds(7200) }),
      text: /^You have hit your ChatGPT usage limit \(plus plan\)\. Try again in ~120 min\.$/,
      category: "unknown",
      reason,
    },
    {
      // Pi says the same of every 429 of ChatGPT.
      name: "a throttle of ChatGPT",
      wire: CHATGPT,
      respond: () => answer(429, { code: "rate_limit_exceeded", message: "Slow down." }),
      text: /^You have hit your ChatGPT usage limit\.$/,
      category: "unknown",
    },
    {
      name: "a wait ChatGPT asks for, with retries",
      wire: CHATGPT,
      respond: () => answer(429, { type: "usage_limit_reached" }, LONG_WAIT),
      maxRetries: 1,
      text: /^Server requested 97879s retry delay \(max: 60s\)$/,
      category: "unknown",
      reason,
    },
    {
      name: "Google's daily quota",
      wire: GOOGLE,
      respond: () => answer(429, googleQuota("GenerateRequestsPerDayPerProjectPerModel-FreeTier")),
      text: /^\{"error":\{"code":429/,
      category: "rate_limited",
      reason,
    },
    {
      name: "Google's per-minute limit",
      wire: GOOGLE,
      respond: () => answer(429, googleQuota("GenerateRequestsPerMinutePerProjectPerModel")),
      text: /^\{"error":\{"code":429/,
      category: "rate_limited",
    },
  ];

  for (const { name, wire, respond, maxRetries, text, category, reason: expected } of CASES) {
    it(`${expected ? "is named" : "has no reason"}: ${name}`, async () => {
      const failed = await reportedBy(wire, respond, { apiKey: chatGptToken, maxRetries });
      const message = failed.errorMessage!;
      expect(message).toMatch(text);
      const classified = classifyModelError({ message });
      expect({ category: classified.category, reason: classified.reason }).toEqual({
        category,
        reason: expected,
      });
    });
  }
});

/**
 * Where the two classifiers may NOT diverge: the alias boundary's own sentence.
 *
 * Everything above records deliberate disagreements over REAL provider text —
 * the vendor's prose carries signals ours does not read, and that is fine. Here
 * the vendor's prose is gone by construction (the boundary replaced it, so an
 * alias cannot leak through it) and the forwarded status is the only evidence
 * left. A disagreement on THAT is not a difference of opinion, it is one side
 * misreading the only fact in the sentence.
 *
 * This lives here rather than in `packages/core/test/` because
 * `oxlint.config.ts` bans `@earendil-works/pi-*` from core's src AND test —
 * core cannot import the SDK, so the table it asserts is hard-coded there and
 * checked against the real classifier here.
 */
describe("both classifiers agree on every forwardable alias status", () => {
  // Derived from the boundary itself rather than re-listed: the message only
  // carries `(status N)` for a status the boundary is willing to disclose, so
  // sweeping recovers the set without core having to export it.
  const FORWARDABLE = Array.from({ length: 500 }, (_, i) => 100 + i).filter((status) =>
    syntheticAliasClassifierMessage(status).includes(`(status ${status})`),
  );

  it("recovers the fourteen forwardable statuses (positive control)", () => {
    expect(FORWARDABLE).toEqual([
      400, 401, 403, 404, 405, 408, 409, 413, 415, 429, 500, 502, 503, 504,
    ]);
  });

  for (const path of ["message only", "status also unwrapped"] as const) {
    it(`agrees on every one of them (${path})`, () => {
      const disagreements = FORWARDABLE.filter((status) => {
        const message = syntheticAliasClassifierMessage(status);
        const platform = classifyModelError({
          message,
          ...(path === "message only" ? {} : { status }),
        }).retryable;
        return vendorRetryable(message) !== platform;
      });
      expect(disagreements).toEqual([]);
    });
  }
});
