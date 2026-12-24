// SPDX-License-Identifier: Apache-2.0

/**
 * Response-forwarding + usage-metering for the `/api/llm-proxy/*` surfaces
 * (the protocol-adapter core, {@link proxyLlmCall}):
 *
 *   - strip `content-encoding`/`content-length` from the forwarded headers
 *     (Bun's `fetch` already decompressed the body, so echoing the upstream
 *     encoding would make the caller re-decode plaintext → ZlibError);
 *   - tap the teed SSE stream to extract usage WITHOUT buffering the whole
 *     response;
 *   - insert a usage row priced by Pi's `calculateCost` for this ONE request
 *     (price tiers honoured), handing transient DB failures to the durable
 *     usage-retry queue.
 *
 * Accounting invariant: EVERY 2xx upstream reply produces exactly one ledger
 * row. When usage cannot be parsed (interrupted SSE tap, non-JSON body, a
 * provider that emitted no usage frame) the row is written with zero tokens and
 * a marked `request_id` — see {@link UNPARSED_USAGE_REQUEST_ID_PREFIX}. Upstream
 * ERRORS (non-2xx) are the only un-metered branch: no tokens were produced.
 */

import { createInFlightRegistry } from "../../lib/in-flight.ts";
import { logger } from "../../lib/logger.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { recordLlmUsageReliably } from "../llm-usage-retry.ts";
import { resolvePricingStatus } from "../pricing-provenance.ts";
import { requestCostUsd } from "../token-cost.ts";
import type { LlmUsageEntry } from "../llm-usage-ledger.ts";
import type { ModelCost } from "@appstrate/core/module";
import type { TokenUsage } from "@appstrate/afps-shared/token-usage";
import type { ModelSwap } from "@appstrate/core/sidecar-types";
import {
  swapResponseModelJson,
  createSseModelSwapStream,
  syntheticAliasErrorBody,
  LLM_PASSTHROUGH_RESPONSE_HEADERS,
  projectAliasUpstreamStatus,
} from "@appstrate/core/model-swap";
import {
  stripUpstreamResponseHeaders,
  withIdleBound,
  STREAM_IDLE,
} from "@appstrate/connect/proxy-primitives";
import type { BoundModel } from "../org-models.ts";
import { asRecord, LLM_STREAM_IDLE_TIMEOUT_MS, parseSseDataFrame } from "./helpers.ts";
import type { LlmProxyAdapter, LlmProxyPrincipal, UpstreamUsage } from "./types.ts";

/** A top-level `error` object, not beside generated `choices` (the SSE swap's rule). */
function isErrorBody(body: unknown): boolean {
  const o = asRecord(body);
  return o !== null && asRecord(o["error"]) !== null && !("choices" in o);
}

/**
 * The error a 2xx reply carries, in its JSON body or in one event of its stream, or null: its
 * `error`, whatever its type, the one of a Responses `response.failed`, or its `error` event, whose
 * fields are the event's own.
 */
function carriedError(payload: unknown): unknown {
  const o = asRecord(payload);
  if (!o) return null;
  return o["error"] ?? asRecord(o["response"])?.["error"] ?? (o["type"] === "error" ? o : null);
}

/** Clone upstream response headers, dropping hop-by-hop + stale content encoding/length. */
const cloneResponseHeaders = stripUpstreamResponseHeaders;

/**
 * Client-facing response headers for one upstream reply.
 *
 * No swap → the permissive {@link cloneResponseHeaders} (unchanged behavior).
 * That clone forwards `server: cloudflare`, `cf-ray`, `anthropic-*`,
 * `openai-organization`, … — headers that fingerprint the backing provider
 * even when every body field is swapped. An aliased model therefore gets only
 * the shared allowlist ({@link LLM_PASSTHROUGH_RESPONSE_HEADERS}), copying
 * just the entries present upstream.
 */
function buildClientHeaders(upstream: Headers, swap: ModelSwap | null | undefined): Headers {
  if (!swap) return cloneResponseHeaders(upstream);
  const headers = new Headers();
  for (const name of LLM_PASSTHROUGH_RESPONSE_HEADERS) {
    const value = upstream.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/**
 * Synthesized neutral error response for an aliased model — the upstream
 * body never reaches the caller (see {@link syntheticAliasErrorBody});
 * `reason` and `logFields` carry the server-side detail instead.
 */
function syntheticAliasErrorResponse(
  swap: ModelSwap,
  upstream: Headers,
  status: number,
  reason: string,
  logFields: Record<string, unknown>,
): Response {
  logger.warn(reason, logFields);
  const headers = buildClientHeaders(upstream, swap);
  // The synthesized body is JSON even when the upstream's wasn't.
  headers.set("content-type", "application/json");
  // Project BEFORE disclosing. A vendor- or CDN-specific code (Anthropic's 529,
  // Cloudflare's 520-526) fingerprints the backing as surely as its prose does,
  // and here the status is disclosed twice over: in the body and as the HTTP
  // status itself.
  const projected = projectAliasUpstreamStatus(status);
  return new Response(syntheticAliasErrorBody(swap, projected), {
    status: projected,
    headers,
  });
}

/**
 * Upper bound on usage-bearing frames retained by {@link tapSseUsage}.
 * Most providers emit at most two (Anthropic: `message_start` + terminal
 * `message_delta`; OpenAI-compatible: the terminal frame when
 * `stream_options.include_usage` is set). The cap only guards against a
 * provider stamping usage on every frame, as Google does.
 */
const MAX_RETAINED_USAGE_FRAMES = 64;

/** Default of `LLM_PROXY_LIMITS.max_request_bytes`. */
export const DEFAULT_MAX_REQUEST_BYTES = 10 * 1024 * 1024;

/**
 * Output a terminal frame may add to what the request sent: ≥ 128k output
 * tokens of text and encrypted reasoning, JSON-escaped. Server tools, which
 * would inflate it, are refused by the adapters.
 */
const TERMINAL_FRAME_OUTPUT_MARGIN = 4 * 1024 * 1024;

/**
 * Largest SSE frame {@link tapSseUsage} buffers whole. A terminal frame may
 * repeat the request (OpenAI Responses echoes instructions and tools) plus the
 * output, so the bound follows the request limit. It bounds memory, not
 * metering: a larger frame — JSON `\uXXXX` escaping alone can triple the echo —
 * streams through a {@link frameSkeleton} instead.
 */
export function usageFrameBound(maxRequestBytes: number): number {
  return maxRequestBytes + TERMINAL_FRAME_OUTPUT_MARGIN;
}

/** The blank line ending an SSE frame, LF or CRLF (Google's). */
const FRAME_DELIMITER = /\r?\n\r?\n/g;
const DELIMITER_TAIL = 3;

/** Nesting a skeleton keeps: `{"response":{"usage":{"input_tokens_details":{…}}}}`. */
const SKELETON_MAX_DEPTH = 4;
/** Longest string (key or value) a skeleton keeps; a longer one becomes `""`. */
const SKELETON_MAX_STRING = 256;
/** Largest skeleton (chars); past it the frame yields no usage. */
const SKELETON_MAX_CHARS = 1024 * 1024;
const QUOTE_OR_BACKSLASH = /["\\]/g;

interface FrameSkeleton {
  push(text: string): void;
  /** The skeleton as a JSON text, or null when the frame was not one whole object. */
  finish(): string | null;
}

/**
 * Stream an SSE frame's JSON payload into a bounded skeleton of the same shape:
 * arrays and objects nested past {@link SKELETON_MAX_DEPTH} are emptied, long
 * strings blanked, whitespace dropped. Every adapter's usage sits at a shallow,
 * array-free path, so the adapter parses the skeleton exactly as it would the
 * frame — and a `usage` key the caller planted in echoed content (a tool
 * schema, a message) is emptied with its container, never mistaken for it.
 */
function frameSkeleton(): FrameSkeleton {
  let out = "";
  let depth = 0;
  /** Depth of the container being emptied, 0 when none. */
  let skipFrom = 0;
  let started = false;
  let closed = false;
  let tooBig = false;
  let inString = false;
  let escaped = false;
  let str = "";
  let strTooLong = false;
  const emit = (text: string): void => {
    if (skipFrom !== 0 || tooBig) return;
    out += text;
    if (out.length > SKELETON_MAX_CHARS) tooBig = true;
  };
  const keep = (text: string): void => {
    if (skipFrom !== 0 || strTooLong) return;
    if (str.length + text.length > SKELETON_MAX_STRING) strTooLong = true;
    else str += text;
  };
  return {
    push(text) {
      for (let i = 0; i < text.length && !closed; i++) {
        if (inString) {
          if (escaped) {
            escaped = false;
            keep(text[i]!);
            continue;
          }
          QUOTE_OR_BACKSLASH.lastIndex = i;
          const special = QUOTE_OR_BACKSLASH.exec(text)?.index ?? text.length;
          keep(text.slice(i, special));
          i = special;
          if (i === text.length) break;
          if (text[i] === "\\") {
            escaped = true;
            keep("\\");
          } else {
            inString = false;
            emit(`"${strTooLong ? "" : str}"`);
          }
          continue;
        }
        const c = text[i]!;
        if (!started) {
          if (c !== "{") continue;
          started = true;
        }
        if (c === '"') {
          inString = true;
          str = "";
          strTooLong = false;
        } else if (c === "{" || c === "[") {
          depth++;
          if (skipFrom === 0 && (c === "[" || depth > SKELETON_MAX_DEPTH)) {
            emit(c === "[" ? "[]" : "{}");
            skipFrom = depth;
          } else emit(c);
        } else if (c === "}" || c === "]") {
          if (skipFrom === depth) skipFrom = 0;
          else emit(c);
          closed = --depth === 0;
        } else if (c !== " " && c !== "\n" && c !== "\r" && c !== "\t") {
          emit(c);
        }
      }
    },
    finish() {
      return closed && !tooBig ? out : null;
    },
  };
}

/** Longest upstream error message (or raw excerpt) kept in server logs (chars). */
export const UPSTREAM_ERROR_LOG_CHARS = 300;

/**
 * Log fields describing an upstream error body. A vendor 400 can echo prompt
 * fragments, so only the error's `type` / `code` and a truncated `message` are
 * kept — read from `error` (OpenAI, Anthropic) or the root (Mistral); a body
 * with no readable message falls back to a truncated raw excerpt.
 */
function upstreamErrorLogFields(bodyText: string): Record<string, unknown> {
  let root: Record<string, unknown> | null = null;
  try {
    root = asRecord(JSON.parse(bodyText));
  } catch {
    // not JSON — raw excerpt below
  }
  const err = asRecord(root?.["error"]) ?? root;
  const message = err?.["message"];
  if (typeof message !== "string")
    return { bodySample: bodyText.slice(0, UPSTREAM_ERROR_LOG_CHARS) };
  const fields: Record<string, unknown> = {
    errorMessage: message.slice(0, UPSTREAM_ERROR_LOG_CHARS),
  };
  for (const [key, field] of [
    ["type", "errorType"],
    ["code", "errorCode"],
  ] as const) {
    const value = err?.[key];
    if (typeof value === "string" || typeof value === "number") fields[field] = value;
  }
  return fields;
}

/**
 * Tap a teed SSE stream and extract usage WITHOUT retaining the full response
 * (accumulating every frame would be O(response) memory per in-flight
 * stream). Frames are parsed as delimited, once; only those that individually
 * yield usage (probed via `adapter.parseSseUsage([event])`) are retained, in
 * arrival order, and the adapter extracts the final result from that subset —
 * behaviour-identical to scanning every frame for either shipped adapter.
 *
 * IDLE BOUND — the same one {@link guardSseTeardown} applies to the CLIENT
 * branch, and it has to be here too. `tee()` cancels its source only once BOTH
 * branches are cancelled, so bounding the client branch alone left this tap
 * holding a pending `read()` forever: the upstream socket, its body and this
 * promise stayed pinned with no absolute deadline behind them (`guardedFetch`
 * detaches its timer at the headers). It also broke the module's accounting
 * invariant — a tap that never finishes never calls `meter`, so a stalled 2xx
 * produced no ledger row at all. On expiry the tap returns what it managed to
 * parse (usually `null`), which the caller meters as an unparsed-usage row.
 *
 * `onReplyEnd` is told of the first error an event carries, as it comes, or of null once the
 * stream ended without one. A stream cut before its end tells nothing.
 */
export async function tapSseUsage(
  stream: ReadableStream<Uint8Array>,
  adapter: LlmProxyAdapter,
  {
    maxFrameChars = usageFrameBound(DEFAULT_MAX_REQUEST_BYTES),
    idleTimeoutMs = LLM_STREAM_IDLE_TIMEOUT_MS,
    onReplyEnd,
  }: {
    maxFrameChars?: number;
    idleTimeoutMs?: number;
    onReplyEnd?: (error: unknown) => void;
  } = {},
): Promise<UpstreamUsage | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  /** Where the next delimiter search starts: the buffer before it holds none. */
  let scanFrom = 0;
  /** The frame above `maxFrameChars` being streamed into a skeleton, up to its delimiter. */
  let oversized: FrameSkeleton | null = null;
  const usageFrames: unknown[] = [];
  let ended = false;
  let failed = false;
  const considerFrame = (frame: string): void => {
    const event = parseSseDataFrame(frame);
    const error = failed ? null : carriedError(event);
    if (error !== null) {
      failed = true;
      onReplyEnd?.(error);
    }
    if (adapter.parseSseUsage([event]) === null) return;
    if (usageFrames.length >= MAX_RETAINED_USAGE_FRAMES) {
      // Keep the FIRST retained frame (Anthropic's `message_start` seeds
      // input/cache tokens) and the newest tail; drop the oldest intermediate
      // — both adapters let later frames supersede it.
      usageFrames.splice(1, 1);
    }
    usageFrames.push(event);
  };
  const considerOversized = (skeleton: FrameSkeleton): void => {
    const json = skeleton.finish();
    if (json !== null) considerFrame(`data: ${json}`);
  };
  try {
    for (;;) {
      const outcome = await withIdleBound(reader.read(), idleTimeoutMs);
      if (outcome === STREAM_IDLE) {
        logger.warn("llm-proxy: SSE usage tap idle timeout — metering what was parsed", {
          idleTimeoutMs,
        });
        // Releasing THIS branch is half of what cancels the tee'd source; the
        // client branch releases the other half in `guardSseTeardown`.
        void reader.cancel(new Error("llm-proxy: SSE idle timeout")).catch(() => {});
        break;
      }
      const { value, done } = outcome;
      if (done) {
        ended = true;
        break;
      }
      if (value) buffer += decoder.decode(value, { stream: true });
      // Split on SSE frame delimiter (blank line). Keep the tail in the
      // buffer until the next chunk — a frame may straddle chunks.
      for (;;) {
        FRAME_DELIMITER.lastIndex = scanFrom;
        const delimiter = FRAME_DELIMITER.exec(buffer);
        if (!delimiter) break;
        const frame = buffer.slice(0, delimiter.index);
        if (oversized) {
          oversized.push(frame);
          considerOversized(oversized);
          oversized = null;
        } else considerFrame(frame);
        buffer = buffer.slice(delimiter.index + delimiter[0].length);
        scanFrom = 0;
      }
      scanFrom = Math.max(0, buffer.length - DELIMITER_TAIL);
      if (oversized || buffer.length > maxFrameChars) {
        if (!oversized) {
          logger.warn("llm-proxy: SSE frame above the usage-frame bound — metering its skeleton", {
            maxFrameChars,
          });
          oversized = frameSkeleton();
        }
        // The last chars may be the start of a `\r\n\r\n`.
        oversized.push(buffer.slice(0, -DELIMITER_TAIL));
        buffer = buffer.slice(-DELIMITER_TAIL);
        scanFrom = 0;
      }
    }
    if (oversized) {
      oversized.push(buffer);
      considerOversized(oversized);
    } else if (buffer.trim().length > 0) considerFrame(buffer);
    if (ended && !failed) onReplyEnd?.(null);
  } catch (err) {
    logger.warn("llm-proxy: stream tap read failed — usage not recorded", {
      error: getErrorMessage(err),
    });
    return null;
  }
  return adapter.parseSseUsage(usageFrames);
}

export interface RecordUsageInputs {
  principal: LlmProxyPrincipal;
  runId: string | null;
  /**
   * Chat session this call belongs to, propagated from the VALIDATED loopback
   * bearer's claims (never a spoofable header). Only set for chat's built-in
   * proxy-routed turns; null for headless/CLI proxy calls.
   */
  chatSessionId: string | null;
  /** The Appstrate preset id (org model row id) — stored as `llm_usage.model`. */
  presetId: string;
  resolved: BoundModel;
  usage: UpstreamUsage | null;
  durationMs: number;
}

/**
 * Prefix stamped on the `request_id` of a row recorded for a 2xx upstream reply
 * whose usage could NOT be parsed (SSE tap interrupted, non-JSON body, provider
 * that emitted no usage frame). `request_id` is a server-side dedup key that no
 * consumer parses, which makes it the one place a marker can live without a
 * schema change — `SELECT … WHERE request_id LIKE 'usage-unparsed:%'` gives ops
 * the exact list of paid-but-unpriced calls.
 */
export const UNPARSED_USAGE_REQUEST_ID_PREFIX = "usage-unparsed:";

/**
 * Insert one `llm_usage` row (source="proxy") via the single ledger writer.
 * A transient DB failure is durably queued with the same request id; if BOTH
 * Postgres and the retry queue are unavailable, the error propagates instead of
 * silently losing billable usage.
 *
 * A 2xx reply with NO parseable usage still writes a row — zero tokens, zero
 * cost, `request_id` marked with {@link UNPARSED_USAGE_REQUEST_ID_PREFIX}. The
 * provider was paid for that call; recording nothing made it invisible to
 * `runs.cost` AND to the billing cursor, so the platform could not even count
 * how much it was blind to. An accountable zero row is auditable; silence is
 * not.
 *
 * `writeEntry` is the ledger seam — the durable proxy write by default, injected
 * by tests that assert the SHAPE of the row this function builds.
 */
export async function recordProxyUsage(
  inputs: RecordUsageInputs,
  writeEntry: (entry: LlmUsageEntry) => Promise<void> = (entry) =>
    recordLlmUsageReliably(entry, { onConflict: "proxy-idempotent" }),
): Promise<void> {
  const unparsed = inputs.usage === null;
  if (unparsed) {
    logger.error("llm-proxy: successful response contained no parseable usage", {
      orgId: inputs.principal.orgId,
      presetId: inputs.presetId,
      runId: inputs.runId,
      credentialSource: inputs.resolved.credentialSource,
    });
  }
  const usage: UpstreamUsage = inputs.usage ?? { inputTokens: 0, outputTokens: 0 };

  // Provenance of the cost below, classified from the SAME inputs the cost is
  // computed from. An unparsed row is `unpriced` whatever the rates: its $0
  // prices nothing the vendor billed.
  const pricingStatus = unparsed
    ? "unpriced"
    : resolvePricingStatus({
        orgId: inputs.principal.orgId,
        model: inputs.presetId,
        usage: toTokenUsage(usage),
        cost: inputs.resolved.cost ?? null,
        context: { source: "proxy", runId: inputs.runId, realModel: inputs.resolved.modelId },
      });

  await writeEntry({
    source: "proxy",
    orgId: inputs.principal.orgId,
    apiKeyId: inputs.principal.kind === "api_key" ? inputs.principal.apiKeyId : null,
    userId: inputs.principal.kind === "jwt_user" ? inputs.principal.userId : null,
    // Attribution invariant: `runId` must reference a run in
    // `principal.orgId` — the route validates the caller-supplied
    // `X-Run-Id` before the upstream call (`requireAttributableRun`), and
    // the composite FK `llm_usage(run_id, org_id) → runs(id, org_id)`
    // enforces it structurally for every new row. A row is attributed to at
    // most one context (ledger check `llm_usage_context_single`), so a
    // run-pinned call never also carries a chat session id — runId wins.
    runId: inputs.runId,
    chatSessionId: inputs.runId ? null : inputs.chatSessionId,
    model: inputs.presetId,
    realModel: inputs.resolved.modelId,
    api: inputs.resolved.apiShape,
    // Which credential set reached the provider (platform vs customer-supplied),
    // and the credential row that served it, as a run pins it: none for a
    // platform key or an alias (whose backing is never disclosed).
    credentialSource: inputs.resolved.credentialSource,
    payerUserId: inputs.resolved.payerUserId ?? null,
    credentialId:
      inputs.resolved.credentialSource === "system" || inputs.resolved.aliased
        ? null
        : (inputs.resolved.credentialId ?? null),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    costUsd: computeCostUsd(usage, inputs.resolved.cost ?? null),
    pricingStatus,
    durationMs: inputs.durationMs,
    // Stable across durable retries. `proxy-idempotent` maps an uncertain
    // post-commit acknowledgement to a no-op on replay.
    requestId: unparsed
      ? `${UNPARSED_USAGE_REQUEST_ID_PREFIX}${crypto.randomUUID()}`
      : crypto.randomUUID(),
  });
}

function toTokenUsage(usage: UpstreamUsage): TokenUsage {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadTokens ?? 0,
    cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
  };
}

/** USD cost of ONE upstream request — each proxy row is one, so price tiers apply. */
export function computeCostUsd(usage: UpstreamUsage, cost: ModelCost | null): number {
  return requestCostUsd(toTokenUsage(usage), cost);
}

/** Per-call metering context for {@link forwardMeteredResponse}. */
export interface MeteredForwardContext {
  principal: LlmProxyPrincipal;
  runId: string | null;
  /** Chat session (from the validated loopback token) — see {@link RecordUsageInputs.chatSessionId}. */
  chatSessionId: string | null;
  /** The Appstrate preset id (stored as `llm_usage.model`). */
  presetId: string;
  resolved: BoundModel;
  /** `Date.now()` captured just before the upstream fetch (for `durationMs`). */
  started: number;
  /** Platform `Request-Id`, for the upstream-error log. */
  requestId: string;
}

/** Per-call knobs of {@link forwardMeteredResponse}. */
interface MeteredForwardOptions {
  /**
   * Model-alias swap. When set, the real upstream id echoed by the
   * upstream is rewritten back to the alias on the success branches (SSE
   * frames, JSON body), upstream error bodies are REPLACED with a synthetic
   * neutral envelope, and response headers are reduced to the shared allowlist
   * — so the caller never sees the backing model. The usage tap reads the
   * untouched stream, so accounting still sees the real id. `null` forwards
   * verbatim — a non-aliased preset has nothing to swap.
   */
  swap?: ModelSwap | null;
  /**
   * Ledger writer. Defaults to {@link recordProxyUsage} (the single ledger
   * writer); injected by tests that exercise the forwarding branches without a
   * database. Every 2xx branch calls it exactly once — including the ones that
   * could not parse usage, which is what makes a paid call impossible to lose.
   */
  recordUsage?: (inputs: RecordUsageInputs) => Promise<void>;
  /** Largest SSE frame the usage tap buffers ({@link usageFrameBound}). */
  maxFrameChars?: number;
  /**
   * Told how a 2xx reply ended: with the error it carries, or with none (null). Not told of one
   * that was cut or is not JSON. Never rejects.
   */
  onReplyEnd?: (error: unknown) => Promise<void>;
}

/** `controller.close()` throws if the stream is already closed/errored (e.g. the
 * consumer cancelled mid-pull). That is not a teardown — swallow it. */
function closeSafely(controller: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    controller.close();
  } catch {
    // already closed/errored — nothing to do
  }
}

/**
 * Wrap an SSE source so a teardown that rejects/throws AFTER the response
 * headers are already on the wire is caught HERE — at the seam we own —
 * instead of escaping the request lifecycle as an unhandled rejection.
 *
 * Context: the upstream body is `tee()`d into a client branch and a metering
 * branch. The metering tap is already guarded (its `.catch` logs + no-ops).
 * The client branch — returned as the `Response` body, sometimes
 * `pipeThrough`-swapped for model aliases — was not. When an upstream gateway
 * breaks mid-flux the `tee()` branch rejects with no request `try/catch` left
 * to catch it. On a single-process multi-tenant server that lands as a
 * process-level `unhandledRejection` — one tenant's broken stream threatening
 * every tenant.
 *
 * IMPORTANT — wrap BEFORE the alias-swap `pipeThrough`, not after. The guarded
 * wrapper never errors (it closes cleanly on an upstream reject), so the
 * internal `pipeTo` that `pipeThrough` runs sees a normal close instead of a
 * rejected abort. That removes the leak regardless of whether the runtime
 * marks `pipeThrough`'s internal pipe promise `[[handled]]` — guarding the
 * consumer read alone would not. The swap transform then flushes its buffered
 * partial line on that clean close.
 *
 * `pull` is demand-driven, so backpressure is preserved and nothing is
 * buffered. `onTeardownError` fires for a genuine upstream read rejection and
 * for an inter-chunk idle timeout — never for a consumer-cancel close race
 * (those are swallowed).
 *
 * IDLE BOUND — read before touching. `idleTimeoutMs` caps how long the UPSTREAM
 * may stay silent between two chunks. Because `pull` is demand-driven, the
 * timer must be armed against the PENDING `reader.read()` and cleared the
 * moment it settles: that promise is pending exactly while the upstream is
 * silent AND the consumer is waiting for a chunk. A stream-level watchdog, or
 * any timer that keeps running between pulls, would instead kill a merely SLOW
 * CONSUMER on a healthy upstream — a browser tab throttled in the background is
 * enough to trip it. Do not "simplify" it into one long-lived timer.
 *
 * WHY EXPIRY IS A TEARDOWN-ERROR-AND-CLEAN-CLOSE, NOT A STREAM ERROR: the
 * invariant this whole function exists to hold is that the guarded stream NEVER
 * errors. It is wrapped BEFORE the alias-swap `pipeThrough`, and an erroring
 * source there re-creates precisely the unhandled-rejection leak documented
 * above — one tenant's stalled provider taking down a multi-tenant process.
 * Erroring on idle would trade a bug for the same bug with a nicer message. The
 * signal is not lost: `onTeardownError` logs it at the call site, and the
 * caller sees the same truncated SSE stream an upstream reject already
 * produces. That is the best achievable at this seam.
 */
export function guardSseTeardown(
  source: ReadableStream<Uint8Array>,
  onTeardownError: (err: unknown) => void,
  idleTimeoutMs: number = LLM_STREAM_IDLE_TIMEOUT_MS,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: Awaited<ReturnType<typeof reader.read>> | typeof STREAM_IDLE;
      try {
        result = await withIdleBound(reader.read(), idleTimeoutMs);
      } catch (err) {
        // The only genuine teardown signal: the upstream/tee branch rejected
        // mid-flux. Report once, then close the client stream cleanly (the
        // caller sees a truncated SSE stream — the best achievable here).
        onTeardownError(err);
        closeSafely(controller);
        return;
      }
      if (result === STREAM_IDLE) {
        // Not every pi-ai adapter honours its own `timeoutMs`, so this proxy
        // is the only provider-agnostic place a stalled stream can be caught
        // at all.
        //
        // THIS MESSAGE NEVER LEAVES THE SERVER: `onTeardownError` is a logger
        // call at its only call site (`forwardMeteredResponse` below), and by
        // this module's own contract the client stream closes CLEANLY rather
        // than carrying an error. The caller sees a truncated SSE stream.
        //
        // That truncation is what a Pi-driven caller classifies on, and it
        // classifies as retryable without help from this text: pi-ai's adapters
        // throw on a premature end — `openai-completions.js` "Stream ended
        // without finish_reason" (whenever `compat.supportsFinishReason`, its
        // default), `anthropic-messages.js` "Anthropic stream ended before
        // message_stop" — and those match
        // `RETRYABLE_PROVIDER_ERROR_PATTERN` (`dist/utils/retry.js`:
        // `ended without`, `stream ended before message_stop`). So the wording
        // below is free to change; keep it operator-legible.
        onTeardownError(
          new Error(`LLM upstream stream timed out: no data received for ${idleTimeoutMs}ms`),
        );
        // Release the upstream/tee branch, then close cleanly per the contract
        // above. Swallow a cancel rejection so teardown can't itself escape.
        // This is only HALF the reclamation — `tee()` cancels its source once
        // BOTH branches are cancelled, and the metering tap holds the other
        // one; it carries the same idle bound for exactly that reason.
        void reader.cancel(new Error("llm-proxy: SSE idle timeout")).catch(() => {});
        closeSafely(controller);
        return;
      }
      if (result.done) {
        closeSafely(controller);
        return;
      }
      try {
        controller.enqueue(result.value);
      } catch {
        // Consumer cancelled between read and enqueue — not a teardown.
      }
    },
    cancel(reason) {
      // Client disconnected — release the upstream/tee branch. Swallow a
      // cancel rejection so teardown cleanup can't itself escape.
      void reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Streams still being metered — the tap settles once the stream ended and its
 * row is written. A run's calls are tracked under its id.
 */
const inFlightMetering = createInFlightRegistry();

/**
 * Await in-flight streamed calls and their ledger writes, capped at
 * `timeoutMs`. Graceful shutdown calls it so a recycle does not cut a stream
 * the provider already billed before its usage is recorded.
 */
export function drainProxyMetering(
  timeoutMs: number,
): Promise<{ pending: number; drained: boolean }> {
  return inFlightMetering.drain(timeoutMs);
}

/**
 * Bound of {@link awaitRunProxyMetering}. The tap of a stream whose client read
 * it to the end ends with it, leaving one ledger insert: well under this. A tap
 * still reading after a kill is a generation the provider has not finished (the
 * upstream fetch outlives its client), which no short wait covers and a long one
 * would hold a stop-time finalize within `PLATFORM_STOP_FINALIZE_TIMEOUT_MS` on.
 * A cancelled run does not wait at all (`finalizeRun`): its last call is still
 * generating, and the run can be continued only once it has ended.
 */
export const RUN_PROXY_METERING_WAIT_MS = 2_000;

/**
 * Await the streamed calls of `runId` still being metered IN THIS PROCESS,
 * capped at `timeoutMs` — the finalize barrier before `runs.cost` is cached:
 * an SSE call's row lands only after its tap ends, which can be after the run's
 * loop settled on that last message. A call served by another replica is not
 * visible here. Either way a row landing after the run settled re-caches its
 * spend (`refreshSettledRunSpend`, `state/runs.ts`): waiting here spares that
 * second write for the common case, and the timeout is logged.
 */
export async function awaitRunProxyMetering(
  runId: string,
  timeoutMs: number = RUN_PROXY_METERING_WAIT_MS,
): Promise<{ pending: number; drained: boolean }> {
  const outcome = await inFlightMetering.drain(timeoutMs, runId);
  if (!outcome.drained) {
    logger.warn(
      "llm-proxy: run finalized with proxy metering still in flight — re-cached when it lands",
      {
        runId,
        pending: outcome.pending,
        timeoutMs,
      },
    );
  }
  return outcome;
}

/**
 * Forward an upstream LLM response to the caller and record usage — the single
 * forwarding terminus, reached through the protocol-adapter core
 * ({@link proxyLlmCall}). Handles the three branches
 * identically (errors verbatim + un-metered; SSE teed + tapped out-of-band;
 * non-streaming JSON buffered + metered), with optional
 * alias-swap woven in. Returns the client-facing `Response`.
 *
 * The upstream MUST be the raw fetch Response (its body is consumed here).
 */
export async function forwardMeteredResponse(
  upstream: Response,
  adapter: LlmProxyAdapter,
  ctx: MeteredForwardContext,
  options: MeteredForwardOptions,
): Promise<Response> {
  const { swap } = options;

  const record = options.recordUsage ?? recordProxyUsage;
  const meter = (usage: UpstreamUsage | null): Promise<void> =>
    record({
      principal: ctx.principal,
      runId: ctx.runId,
      chatSessionId: ctx.chatSessionId,
      presetId: ctx.presetId,
      resolved: ctx.resolved,
      usage,
      durationMs: Date.now() - ctx.started,
    });

  // Upstream errors: never meter (no tokens produced). No swap → forwarded
  // verbatim. With a swap the error body is free-form prose that can name the
  // backing anywhere (model id, hostname, provider vocabulary), so it is never
  // forwarded — a synthetic neutral envelope replaces it (whitelist by
  // construction); the upstream detail stays in server logs only.
  if (!upstream.ok) {
    const errorBody = await upstream.text();
    const logFields = {
      requestId: ctx.requestId,
      apiShape: adapter.apiShape,
      status: upstream.status,
      runId: ctx.runId,
      orgId: ctx.principal.orgId,
      presetId: ctx.presetId,
      ...upstreamErrorLogFields(errorBody),
    };
    if (swap) {
      return syntheticAliasErrorResponse(
        swap,
        upstream.headers,
        upstream.status,
        "llm-proxy: upstream error on aliased model — synthesized envelope",
        logFields,
      );
    }
    logger.warn("llm-proxy: upstream error", logFields);
    return new Response(errorBody, {
      status: upstream.status,
      headers: cloneResponseHeaders(upstream.headers),
    });
  }

  const isSse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
  if (isSse && upstream.body) {
    const [clientStream, tapStream] = upstream.body.tee();
    let told: Promise<void> | undefined;
    void inFlightMetering.track(
      tapSseUsage(tapStream, adapter, {
        maxFrameChars: options.maxFrameChars,
        onReplyEnd: (error) => {
          told = options.onReplyEnd?.(error);
        },
      })
        .then(meter)
        .catch((err: unknown) => {
          // The tap is out-of-band of the client stream. Direct DB failures are
          // normally recovered by the durable retry queue; reaching this catch
          // means parsing failed or both persistence channels failed, and must
          // surface loudly rather than become an unhandled rejection.
          logger.error("llm-proxy: SSE usage metering failed", {
            runId: ctx.runId,
            presetId: ctx.presetId,
            error: getErrorMessage(err),
          });
        })
        .then(() => told),
      ctx.runId ?? undefined,
    );
    const headers = buildClientHeaders(upstream.headers, swap);
    // Tell an intermediary not to buffer this stream. `/api/realtime/*` sets
    // this (chat turns included); this SSE producer had none, because both header paths above it derive from the UPSTREAM
    // reply and no model vendor sends it. `/api/llm-proxy/*` is a documented
    // public endpoint returning `text/event-stream`, so a self-hoster who put
    // nginx in front got the whole completion in one batch at the end — the
    // exact symptom the realtime fix was written to remove, on a surface the
    // self-hosting guide told them was already covered.
    headers.set("X-Accel-Buffering", "no");
    // Guard the raw client branch FIRST (before the alias-swap pipe) so the
    // swapped stream is fed by a source that never errors — see
    // {@link guardSseTeardown} for why guarding after `pipeThrough` would leave
    // its internal pipe promise exposed.
    const guarded = guardSseTeardown(clientStream, (err) => {
      logger.error("llm-proxy: SSE client stream teardown failed", {
        runId: ctx.runId,
        presetId: ctx.presetId,
        error: getErrorMessage(err),
      });
    });
    const clientStream2 = swap ? guarded.pipeThrough(createSseModelSwapStream(swap)) : guarded;
    return new Response(clientStream2, { status: upstream.status, headers });
  }

  // Non-streaming JSON: read once, parse for usage, forward an identical copy.
  const bodyText = await upstream.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    // Non-JSON 2xx (unexpected): the upstream accepted and billed the call, so
    // it is METERED as an unparseable-usage row (zero tokens, marked request
    // id) rather than dropped — an invisible paid call is worse than a
    // zero-priced one. With a swap the alias contract can't be upheld on an
    // unparsable body (the echoed real model id can't be rewritten), so
    // synthesize the neutral envelope and degrade the 2xx to a 502: a body the
    // caller can't use as a completion must not masquerade as a success.
    await meter(null);
    if (swap) {
      return syntheticAliasErrorResponse(
        swap,
        upstream.headers,
        502,
        "llm-proxy: non-JSON 2xx on aliased model — synthesized envelope",
        {
          status: upstream.status,
          presetId: ctx.presetId,
          runId: ctx.runId,
          ...upstreamErrorLogFields(bodyText),
        },
      );
    }
    return new Response(bodyText, {
      status: upstream.status,
      headers: cloneResponseHeaders(upstream.headers),
    });
  }

  // The upstream body is fully buffered, so awaiting the insert (or durable
  // retry enqueue) removes the observable race. Streaming uses `void`
  // deliberately — its bytes are already on the wire.
  await meter(adapter.parseJsonUsage(parsed));
  await options.onReplyEnd?.(carriedError(parsed));

  // A 2xx can still carry an error (OpenAI Responses `status: "failed"`), whose
  // prose names the backing: under a swap it gets the error envelope too.
  if (swap && isErrorBody(parsed)) {
    return syntheticAliasErrorResponse(
      swap,
      upstream.headers,
      502,
      "llm-proxy: error body in a 2xx on aliased model — synthesized envelope",
      {
        status: upstream.status,
        presetId: ctx.presetId,
        runId: ctx.runId,
        ...upstreamErrorLogFields(bodyText),
      },
    );
  }

  const headers = buildClientHeaders(upstream.headers, swap);
  // Rewrite the echoed real id back to the alias BEFORE the body leaves the server.
  const clientBody = swap ? swapResponseModelJson(bodyText, swap) : bodyText;
  return new Response(clientBody, { status: upstream.status, headers });
}
