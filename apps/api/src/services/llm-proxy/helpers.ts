// SPDX-License-Identifier: Apache-2.0

/**
 * Shared body-manipulation helpers for `/api/llm-proxy/*` adapters.
 *
 * Every protocol family the proxy supports today (OpenAI Chat
 * Completions, OpenAI Responses, Anthropic Messages, Mistral Chat Completions)
 * speaks JSON with a top-level `model` and a `usage` object (Gemini has neither), and streams via
 * SSE `data: {…}` frames. The transport-level mechanics — JSON parse,
 * `body.model` rewrite, SSE frame extraction — are identical across
 * adapters. Centralising them here keeps each adapter focused on the
 * truly protocol-specific bits (which fields to read out of `usage`,
 * which auth header to set).
 *
 * Adapter-specific behaviour stays in the adapter:
 *   - which usage fields to read (`prompt_tokens` vs `input_tokens`, …)
 *   - which auth header to inject (`Authorization` vs `x-api-key`)
 *
 * The `parseSseDataFrame` helper filters out OpenAI's `[DONE]`
 * terminator. Anthropic never emits that terminator, so the filter is a
 * no-op there — keeping a single shared helper rather than two near-
 * duplicates.
 */

import { parseSseFrames, parseSseJsonData } from "@appstrate/core/sse";
import { isStorableText } from "@appstrate/core/storable-text";
import { getEnv } from "@appstrate/env";
import {
  DEFAULT_LLM_FIRST_RESPONSE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
} from "@appstrate/connect/proxy-primitives";
import { forwardedLlmRequestHeaders } from "@appstrate/connect/llm-request-headers";
import { LLM_PROXY_ROUTES, type ProxiedApiShape } from "@appstrate/runner-pi/llm-proxy-routes";
import { invalidRequest } from "../../lib/errors.ts";

/**
 * Bound on how long an LLM upstream may take to produce its RESPONSE HEADERS
 * on a STREAMING call. Passed as `guardedFetch`'s `timeoutMs`, whose contract
 * is exactly this: it "covers the redirect chain up to the final response's
 * HEADERS … the timer is detached once the response is returned", so a slow
 * but healthy body is never aborted by it.
 *
 * 60 s: a provider asked for `stream: true` emits its first SSE frame within
 * seconds; 60 s is roughly 10× the worst honest TTFB we have observed and
 * still far inside a chat turn's patience. Before this, `timeoutMs` was 0 —
 * no deadline at all, "the caller's disconnect remains the effective bound" —
 * which meant a browser tab left open held a dead upstream connection
 * indefinitely.
 *
 * A subscription's model streams, which the loop opens itself, are bounded with the same value
 * (`services/model-providers/subscription-requests.ts`), so an operator reading a timeout in
 * one log does not have to ask which path produced it.
 *
 * Operator-overridable via `LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS`. The "first frame within
 * seconds" reasoning above describes hosted vendors; an `org_models` row may
 * point at a self-hosted `baseUrl` (Ollama / llama.cpp / vLLM) whose cold model
 * load holds the headers for minutes, and self-hosting is a first-class
 * deployment here — so 60 s is a default, not a law.
 */
export const LLM_FIRST_RESPONSE_TIMEOUT_MS =
  getEnv().LLM_PROXY_FIRST_RESPONSE_TIMEOUT_MS ?? DEFAULT_LLM_FIRST_RESPONSE_TIMEOUT_MS;

/**
 * Bound on how long a NON-STREAMING upstream may take to produce its response
 * headers. This is the case the previous `timeoutMs: 0` existed to protect:
 * with `stream: false` the provider holds the headers for the ENTIRE
 * generation, so the TTFB bound above would cut off any completion longer than
 * a minute.
 *
 * 10 min matches the non-streaming default of the vendor SDKs themselves
 * (OpenAI and Anthropic both default to a 600 s request timeout and warn above
 * it), so nothing that a direct SDK call would have completed is refused here
 * — while a genuinely dead connection still gets reclaimed instead of living
 * as long as the caller's socket.
 *
 * A run's loop never meets it: its model clients are pi-ai provider adapters,
 * which always send `stream: true`.
 */
export const LLM_NON_STREAMING_TIMEOUT_MS = 600_000;

/**
 * Bound on INTER-CHUNK silence once an SSE response is flowing: how long the
 * upstream may say nothing between two body chunks before the proxy declares
 * the stream dead. Enforced in `guardSseTeardown` and `tapSseUsage`
 * (`./metering.ts`) — both tee branches, since releasing only one leaves the
 * upstream socket pinned — because no fetch-level signal can express "silent
 * for 2 min" without also capping the total duration.
 *
 * The value and the reasoning behind it live with the shared default
 * ({@link DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS} in
 * `@appstrate/connect/proxy-primitives`). What is local here is the
 * operator override: `LLM_PROXY_STREAM_IDLE_TIMEOUT_MS`, for the self-hosted
 * `baseUrl` providers whose inter-chunk gaps a hosted-vendor default does not
 * describe.
 */
export const LLM_STREAM_IDLE_TIMEOUT_MS =
  getEnv().LLM_PROXY_STREAM_IDLE_TIMEOUT_MS ?? DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS;

/**
 * Parsed shape of an inbound `/api/llm-proxy/*` request body. Built
 * once at the start of the pipeline so the preset extraction, the
 * streaming detection, and the upstream model rewrite all share a
 * single `JSON.parse` over the raw bytes.
 */
interface ParsedProxyRequest {
  /** Caller-supplied preset id (the value of `body.model`); absent when the URL names the model. */
  presetId?: string;
  /** Whether the reply is a stream: `body.stream === true`, or the URL's own verb. */
  stream: boolean;
  /**
   * Produce a fresh body byte sequence with `model` swapped for
   * `upstreamModelId`. The optional `mutate` callback receives the parsed body
   * right before re-encoding — the seam the protocol adapter prepares it through
   * (`LlmProxyAdapter.prepareRequest`). The rest of the payload is preserved.
   */
  rewriteModel(
    upstreamModelId: string,
    mutate?: (body: Record<string, unknown>) => void,
  ): Uint8Array;
}

/**
 * Parse a `/api/llm-proxy/*` request body once. Throws `invalidRequest`
 * if the payload isn't a JSON object with a non-empty `model` field —
 * the proxy can't route a request without a preset id, unless the URL names it.
 */
export function parseProxyRequest(
  rawBody: Uint8Array,
  apiShape: ProxiedApiShape,
): ParsedProxyRequest {
  const text = new TextDecoder().decode(rawBody);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidRequest("Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidRequest("Request body must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  const encode = (mutate?: (body: Record<string, unknown>) => void): Uint8Array => {
    mutate?.(obj);
    return new TextEncoder().encode(JSON.stringify(obj));
  };
  if (LLM_PROXY_ROUTES[apiShape].modelIn === "url") {
    // Google's body has a `model` too: what the caller wrote there never goes upstream.
    delete obj["model"];
    return { stream: true, rewriteModel: (_upstreamModelId, mutate) => encode(mutate) };
  }
  const model = obj["model"];
  if (typeof model !== "string" || model.length === 0) {
    throw invalidRequest("Request body must include a non-empty `model` field");
  }
  if (!isStorableText(model)) throw invalidRequest("`model` is not a model id", "model");
  return {
    presetId: model,
    stream: obj["stream"] === true,
    rewriteModel(upstreamModelId, mutate) {
      obj["model"] = upstreamModelId;
      return encode(mutate);
    },
  };
}

/**
 * pi-ai `getBetaFeatures` (`api/anthropic-messages.js`) for an API key under
 * `PLATFORM_MODEL_COMPAT` — never its fallback or OAuth betas.
 */
const PI_BETAS: ReadonlySet<string> = new Set([
  "fine-grained-tool-streaming-2025-05-14",
  "interleaved-thinking-2025-05-14",
  "mid-conversation-output-config-2026-07-01",
  "thinking-binding-controls-2026-08-01",
  "inline-tools-2026-09-15",
]);

/**
 * Upstream request headers: the caller's, under the policy of
 * `@appstrate/connect/llm-request-headers`, plus this upstream's auth.
 * The body is re-serialised JSON, hence the forced `content-type`.
 *
 * Billing guard, on every wire (an anthropic-compatible gateway can sit behind
 * any of them): `anthropic-beta` keeps only the betas Pi's own client sends —
 * a beta can switch on a feature billed outside the reported tokens, and an
 * allowlist also closes the ones not shipped yet. `x-anthropic-beta`, an alias
 * some gateways honour, is dropped. It lives here and not in the shared
 * policy, which leaves header-level billing guards to its caller.
 */
export function upstreamHeaders(incoming: Headers, auth: Record<string, string>): Headers {
  const headers = forwardedLlmRequestHeaders(incoming);
  headers.delete("x-anthropic-beta");
  const betas = (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((beta) => beta.trim())
    .filter((beta) => PI_BETAS.has(beta));
  if (betas.length > 0) headers.set("anthropic-beta", betas.join(","));
  else headers.delete("anthropic-beta");
  headers.set("content-type", "application/json");
  for (const [name, value] of Object.entries(auth)) headers.set(name, value);
  return headers;
}

/** Pull `body.usage` out of a parsed JSON response. Returns null if absent or malformed. */
export function extractUsageObject(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object") return null;
  const u = (body as Record<string, unknown>)["usage"];
  if (!u || typeof u !== "object") return null;
  return u as Record<string, unknown>;
}

/** Narrow an unknown value to a plain JSON object, or null. */
export function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Coerce an unknown value into a finite number, or undefined. */
function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Coerce an unknown value into a finite token COUNT — a non-negative number —
 * or undefined when the field is absent/unparseable.
 *
 * A token bucket is priced as `count × rate`, so a negative count reported by a
 * misbehaving upstream would produce a NEGATIVE `cost_usd`: it would *reduce*
 * the run's cost (`computeRunSpend` SUMs the ledger) and, on a system-credential
 * row, the corresponding debit. Nothing downstream re-checks the sign (there is
 * no CHECK on `llm_usage.cost_usd`), so the floor is applied here, at the single
 * point where wire numbers enter the accounting path. Every adapter reads token
 * fields through this helper — never through {@link numberOrUndefined}.
 */
export function tokenCount(v: unknown): number | undefined {
  const n = numberOrUndefined(v);
  return n === undefined ? undefined : Math.max(0, n);
}

/**
 * Extract the JSON payload of an SSE `data: …` frame block (one frame,
 * already split on the blank-line delimiter). Returns null on the OpenAI
 * `[DONE]` terminator or unparseable JSON. Thin wrapper over the shared
 * `@appstrate/core/sse` primitives.
 */
export function parseSseDataFrame(chunk: string): unknown | null {
  const { frames } = parseSseFrames(chunk + "\n\n", "");
  const frame = frames[0];
  return frame ? parseSseJsonData(frame.data) : null;
}

/**
 * Refuse a request setting any of `fields` (anything but absent, `null` or
 * `false`): features the vendor bills outside this request's reported usage.
 */
export function refuseUnmeteredFields(
  body: Record<string, unknown>,
  fields: readonly string[],
): void {
  for (const field of fields) {
    const value = body[field];
    if (value !== undefined && value !== null && value !== false) {
      throw invalidRequest(`\`${field}\` is not supported: its cost cannot be metered`, field);
    }
  }
}

/** OpenAI's tiers billed at the standard rate — the only one Pi's cost records carry. */
const STANDARD_SERVICE_TIERS = new Set<unknown>(["auto", "default"]);

/** Refuse an OpenAI `service_tier` (both wires) billed above the standard rate. */
export function refuseNonStandardServiceTier(body: Record<string, unknown>): void {
  const tier = body["service_tier"];
  if (tier != null && !STANDARD_SERVICE_TIERS.has(tier)) {
    throw invalidRequest("`service_tier` must be `auto` or `default`", "service_tier");
  }
}

/** Nesting {@link refuseLongCacheTtl} walks; Anthropic's deepest holder is at 5. */
const CACHE_CONTROL_MAX_DEPTH = 16;

/**
 * Refuse any `cache_control` whose `ttl` is set and not `"5m"`, wherever it
 * sits in the body: a 1-hour write bills 2× input and the meter prices every
 * cache write as a 5-minute one. Anthropic reads it natively, OpenRouter on
 * the OpenAI wires; Pi sends none under `PLATFORM_MODEL_COMPAT`.
 */
export function refuseLongCacheTtl(body: Record<string, unknown>): void {
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > CACHE_CONTROL_MAX_DEPTH || !value || typeof value !== "object") return false;
    if (Array.isArray(value)) return value.some((item) => walk(item, depth + 1));
    const ttl = asRecord((value as Record<string, unknown>)["cache_control"])?.["ttl"];
    if (ttl !== undefined && ttl !== "5m") return true;
    return Object.values(value).some((item) => walk(item, depth + 1));
  };
  if (walk(body, 0)) throw invalidRequest("`cache_control.ttl` must be `5m`", "cache_control");
}
