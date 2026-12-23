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

/**
 * Google's refusals, in the text Pi really gives each one: its client words the same body in three
 * ways, by how the answer came. The bodies are Google's own.
 */
describe("a Gemini refusal, as Pi reports it", () => {
  const refusal = (code: number, status: string, message: string, details?: object[]) => ({
    body: { error: { code, message, status, details } },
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
    [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [
          {
            quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
            quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
            quotaDimensions: { location: "global", model: "gemini-2.5-flash" },
            quotaValue: "10",
          },
        ],
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" },
    ],
  );
  const REFUSED_KEY = refusal(
    400,
    "INVALID_ARGUMENT",
    "API key not valid. Please pass a valid API key.",
    [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "API_KEY_INVALID",
        domain: "googleapis.com",
        metadata: { service: "generativelanguage.googleapis.com" },
      },
    ],
  );
  const BAD_REQUEST = refusal(400, "INVALID_ARGUMENT", "Unable to process input image.");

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

  async function reported(response: Response): Promise<AssistantMessage> {
    const fetch: typeof globalThis.fetch = Object.assign(async () => response, { preconnect() {} });
    return streamSimple(
      buildPiModel({
        id: "gemini-2.5-flash",
        dialect: null,
        apiShape: "google-generative-ai",
        piProvider: "google",
        baseUrl: "http://127.0.0.1:1",
      }),
      { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      { apiKey: "not-a-key", maxRetries: 0, fetch },
    ).result();
  }

  const CASES: Array<[string, Refusal, ModelErrorCategory]> = [
    // Pi reads the wording ("billing") and gives up within the turn, though `RetryInfo` says when
    // to try again; the platform offers the user a retry.
    ["a per-minute limit", THROTTLE, "rate_limited"],
    ["a refused key", REFUSED_KEY, "credential_unavailable"],
    ["an invalid request", BAD_REQUEST, "invalid_request"],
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
