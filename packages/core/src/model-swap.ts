// SPDX-License-Identifier: Apache-2.0

/**
 * Model-alias swap: callers see a vanity id (`alias`); the real upstream id
 * (`real`) stays server-side. Requests are rewritten alias→real and responses
 * real→alias, in JSON and in SSE, by the platform gateway (`apps/api`,
 * `/api/llm-proxy/*`), at known JSON locations, never by a blind replace.
 */

import { asRecordOrNull, isPlainObject } from "./safe-json.ts";
import type { ModelSwap } from "./sidecar-types.ts";

/**
 * Reason an aliased model fails its configuration invariants, or `null`:
 *   - `missing_label` — a derived label names the real backing, leaking it on
 *     `/api/models` and `run.model_label`.
 *   - `oauth_provider` — an oauth subscription run calls its upstream with the token
 *     alone, carrying no `modelSwap`, so an alias there could never be swapped.
 *
 * No shape rule: a backing's shape is its provider's, and the platform names the
 * upstream model itself on every `ModelApiShape`, in the body or in the URL.
 */
export type AliasInvariantViolation = "missing_label" | "oauth_provider";

/**
 * The alias invariants, shared by the two boundaries that accept one: the
 * env-seeded registry (skips on violation) and `POST /api/models` (rejects).
 */
export function checkAliasInvariants(input: {
  label?: string | null;
  authMode: "api_key" | "oauth2";
}): AliasInvariantViolation | null {
  if (!input.label) return "missing_label";
  if (input.authMode === "oauth2") return "oauth_provider";
  return null;
}

/** Rewrite the known `model` locations real→alias in a parsed object (mutates). */
function rewriteModelRealToAlias(obj: unknown, swap: ModelSwap): void {
  if (!obj || typeof obj !== "object") return;
  const o = obj as Record<string, unknown>;
  if (o["model"] === swap.real) o["model"] = swap.alias;
  // Google names what served the call, often a dated version of the id requested:
  // whatever it says is the backing.
  if ("modelVersion" in o) o["modelVersion"] = swap.alias;
  // `message` (Anthropic `message_start`) and `response` (OpenAI Responses
  // events) are one-level nestings that also hold the model id.
  for (const key of ["message", "response"] as const) {
    const nested = o[key];
    if (nested && typeof nested === "object") {
      const n = nested as Record<string, unknown>;
      if (n["model"] === swap.real) n["model"] = swap.alias;
    }
  }
}

export function swapResponseModelJson(bodyText: string, swap: ModelSwap): string {
  try {
    const obj = JSON.parse(bodyText);
    rewriteModelRealToAlias(obj, swap);
    return JSON.stringify(obj);
  } catch {
    return bodyText;
  }
}

/**
 * The only response headers forwarded from an upstream LLM provider: content type,
 * `retry-after` / `RateLimit*`, `x-request-id`. The rest fingerprint the backing.
 */
export const LLM_PASSTHROUGH_RESPONSE_HEADERS: readonly string[] = [
  "content-type",
  "retry-after",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "x-request-id",
];

/**
 * Neutral prose for every synthesized alias error; upstream detail stays in the
 * log. FIXED text — nothing is interpolated into it but a status from the
 * enumerated forwardable set, because both classifiers that read it are
 * substring matchers (see {@link syntheticAliasClassifierMessage}).
 */
const ALIAS_UPSTREAM_ERROR_MESSAGE = "Upstream model error";

/**
 * The only upstream statuses an aliased response may carry, and how the rest
 * are collapsed.
 *
 * Every status is judged on TWO INDEPENDENT axes, and a change that trades one
 * for the other is not a fix:
 *
 * 1. VENDOR IDENTITY — may the number be disclosed at all? A status normally
 *    describes the TRANSACTION, not the backing: every candidate backing
 *    (`ModelApiShape` — `anthropic-messages`,
 *    `openai-completions`, `openai-responses`, `openai-codex-responses`,
 *    `mistral-conversations`, `google-generative-ai`) answers 429 when throttled
 *    and 400 on a bad request, so forwarding one costs no opacity. A status only SOME of them
 *    can answer is different: it names the backing as surely as the prose this
 *    boundary scrubs. Those are collapsed.
 *
 * 2. RETRYABILITY — what may the number be collapsed TO? TWO classifiers read
 *    this text, and a status is only correct on this axis when BOTH agree:
 *
 *      - pi-ai's `isRetryableAssistantError` (the run loop's in-turn retry
 *        budget), a regex over the message text. Its
 *        `RETRYABLE_PROVIDER_ERROR_PATTERN` matches the status literals `429`,
 *        `500`, `502`, `503`, `504` and `524`; no other 4xx matches anything
 *        in it, and its `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` keys on
 *        words ("billing", "quota exceeded", "insufficient_quota", …) this
 *        boundary has already replaced with "Upstream model error".
 *      - the platform's own `classifyModelError` (`./model-error`), which
 *        drives the chat surface's retry affordance through `classifyClientTurnError`. It
 *        reads the `(status N)` hint — via `\b[45]\d\d\b` when no envelope
 *        status was unwrapped — and treats the STATUS as authoritative over
 *        the prose around it: any 4xx is terminal, any 5xx transient.
 *
 *    The projected status is the ONLY thing left in that text once the
 *    vendor's prose is replaced, so the collapse TARGET decides retryability,
 *    and one target cannot serve both kinds of failure: collapsing a permanent
 *    failure to `502` has the run loop retry to exhaustion a request that can
 *    never succeed, while forwarding a vendor-identifying code just to keep it
 *    terminal re-opens axis 1.
 *
 * Hence two targets, picked by the CLASS of the status being collapsed: a 4xx
 * becomes {@link ALIAS_COLLAPSED_TERMINAL_UPSTREAM_STATUS} (400 — matched by
 * neither pi-ai pattern, so terminal) and anything else becomes
 * {@link ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS} (502 — retryable). The
 * class is the upstream's own verdict on whether re-sending the identical
 * request could ever help, so the projection preserves it rather than
 * overriding it with whatever the collapse target happens to mean.
 *
 * How each status was judged:
 *
 *   - `400` `401` `403` `404` `408` `409` `429` `500` `502` `503` `504` —
 *     FORWARDED. Generic on axis 1 (every candidate answers them alike), and
 *     verbatim forwarding is exact on axis 2 by construction. Google answers a
 *     refused key with a 400 where the others say 401: both are terminal, and a
 *     400 is what any of them answers to a bad request.
 *   - `405` `413` `415` — FORWARDED. These are verdicts on the request's HTTP
 *     framing (method, body size, media type), not entries in a model API's
 *     error vocabulary: any HTTP server can answer them and no candidate is
 *     singled out by one, so axis 1 is clean. All three are terminal when
 *     forwarded, on both classifiers, which is the right verdict for an
 *     oversized prompt or an unsupported media type — so axis 2 is clean too.
 *
 *     Checked, not assumed: `no substring of "status 413" is in either pi-ai
 *     pattern` was only ever half the answer, and the half it left out was
 *     wrong. `classifyModelError` used to read the fixed words "Upstream model
 *     error" as a transient 5xx and hand `404` `405` `408` `409` `413` `415` —
 *     every forwardable status it did not name explicitly — back to the
 *     retryable side, so the exact failure this bullet cites (an oversized
 *     prompt, retried to the max on a request that can never succeed) was
 *     fixed on the pi-ai path and left live on the platform's own. It now
 *     classifies by the status: 4xx terminal, 5xx transient. Both classifiers
 *     are pinned to agree over all fourteen forwardable statuses by
 *     `packages/runner-pi/test/model-error-divergence.test.ts` (this package may
 * not import the SDK, so the table `packages/core/test/model-error.test.ts`
 * hard-codes is checked against the real predicate there).
 *   - `402` — COLLAPSED. Anthropic, OpenAI, Mistral and Google have no 402 in their
 *     error vocabulary; an aggregating gateway out of credit (OpenRouter) does,
 *     so the number names the backing. The failure is permanent and 400 keeps
 *     it permanent — which is also the only signal left, since the words
 *     `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` keys on are exactly the ones
 *     this boundary scrubs.
 *   - `422` — COLLAPSED. Mistral answers 422 for request-validation failures
 *     where Anthropic, OpenAI and Google answer 400, so 422-vs-400 partitions the
 *     candidates. 400 is both the verdict the others give for the same failure
 *     and terminal.
 *   - `431` — COLLAPSED. A front-end / CDN code (request headers too large),
 *     the same class of tell as `520`–`526`: the model API does not emit it,
 *     the edge in front of it does. Permanent, and 400 keeps it permanent.
 *   - `529`, `520`–`526` — COLLAPSED, the original reason: `529` is Anthropic's
 *     own overload code and `520`–`526` say the backing sits behind Cloudflare.
 *     Both are 5xx and genuinely transient, so 502 hides the tell AND keeps the
 *     run loop's retry.
 *
 * The set stays an allowlist: the space of vendor- and CDN-specific codes is
 * unenumerable, so a code nobody has seen must default to opaque rather than to
 * disclosed — and the class-based target makes that default right on axis 2 as
 * well, since an unknown 4xx then fails fast and an unknown 5xx is retried.
 * When adding one, check it against BOTH axes.
 */
const FORWARDABLE_UPSTREAM_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 405, 408, 409, 413, 415, 429, 500, 502, 503, 504,
]);

/**
 * Collapse target for a TRANSIENT upstream failure: a generic "the upstream hop
 * failed" with no vendor in it, and retryable under pi-ai's classifier.
 */
export const ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS = 502;

/**
 * Collapse target for a PERMANENT upstream failure: a generic "that request was
 * not acceptable", matched by neither pi-ai pattern, so the run loop fails
 * fast instead of re-sending a request that can never succeed.
 */
export const ALIAS_COLLAPSED_TERMINAL_UPSTREAM_STATUS = 400;

/**
 * Project an upstream status onto the aliased surface. The boundary that
 * replaces an upstream failure — the platform gateway's synthesized response —
 * MUST call this before disclosing a status, or the code itself fingerprints the vendor that
 * the body was scrubbed to hide.
 *
 * A collapsed 4xx becomes 400 and a collapsed anything-else becomes 502, so
 * making a status opaque never also makes a permanent failure retryable.
 */
export function projectAliasUpstreamStatus(status: number): number {
  if (FORWARDABLE_UPSTREAM_STATUSES.has(status)) return status;
  return status >= 400 && status < 500
    ? ALIAS_COLLAPSED_TERMINAL_UPSTREAM_STATUS
    : ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS;
}

/**
 * True when `status` may be interpolated into a message a retry classifier
 * reads. The guard is the FORWARDABLE set itself, which makes the integers
 * that can appear in {@link syntheticAliasClassifierMessage} a closed,
 * auditable list of fourteen — not "whatever a caller passed". Every caller
 * already passes either a {@link projectAliasUpstreamStatus} result or a
 * gateway status of its own, so this never fires in practice; it is here so
 * that a future caller cannot widen the token set by accident.
 */
function isDisclosableAliasStatus(status: number | undefined): status is number {
  return status !== undefined && FORWARDABLE_UPSTREAM_STATUSES.has(status);
}

/**
 * CLASSIFIER SIDE of the alias boundary: the neutral string an aliased failure
 * puts in a field that a RETRY CLASSIFIER reads — the `error.message` of
 * {@link syntheticAliasErrorBody}, which pi-ai surfaces as its `errorMessage`.
 *
 * **It takes no {@link ModelSwap}, and that is the whole design.** pi-ai's
 * `isRetryableAssistantError` is a case-insensitive substring alternation over
 * exactly this text — `429`, `500`, `502`, `503`, `504`, `524`, `overloaded`,
 * `rate.?limit`, the timeout family — and the platform's own
 * `classifyModelError` reads a `\b[45]\d\d\b` out of it. An alias is
 * ORG-CONTROLLED text. Interpolated here, `gpt-500-fast` (not a contrived
 * name) made every failure on that alias retryable, terminal `400` included:
 * the org, not the transaction, decided the retry verdict. Sanitizing the
 * alias against the classifier's keywords would couple this file to pi-ai's
 * internals and rot the moment they add a pattern, so the alias is not here to
 * sanitize.
 *
 * **Pass `status` wherever one is known.** It looks like decoration and is not:
 * this string is the ONLY channel a caller has left to classify the failure,
 * because the body it replaced is gone. Omit the status and every aliased
 * failure reads as permanent, so a `429` that the same model on a BYOK
 * credential rides out fails the run instead. Disclosing the integer costs no
 * opacity — a status describes the TRANSACTION, not the backing, and
 * {@link projectAliasUpstreamStatus} has already collapsed the codes that
 * would name one. What stays replaced is the vendor's prose: model ids,
 * hostnames, provider vocabulary, rate-limit copy.
 */
export function syntheticAliasClassifierMessage(status?: number): string {
  const statusHint = isDisclosableAliasStatus(status) ? ` (status ${status})` : "";
  return `${ALIAS_UPSTREAM_ERROR_MESSAGE}${statusHint}`;
}

/**
 * WIRE SIDE of the alias boundary: the caller-facing body replacing a non-2xx
 * upstream response on an ALIASED model. Nothing from upstream survives, only
 * the projected status code and {@link LLM_PASSTHROUGH_RESPONSE_HEADERS}.
 * Carries every family's discriminator (`type: "error"`, `error.message`, and the
 * numeric `error.code` without which Google's SDK skips an error frame) so one
 * shape parses in each SDK.
 *
 * The alias lives in `error.model`, NOT inside `error.message` — an operator
 * still reads which model failed, and the sentence a classifier consumes stays
 * free of org-controlled text. That split is not cosmetic: this body reaches
 * the chat surface's `classifyClientTurnError`, whose status regex matched the
 * `500` in an alias named `gpt-500-fast` and read a terminal `400` as a
 * retryable outage. A structured field cannot be mistaken for prose.
 */
export function syntheticAliasErrorBody(swap: ModelSwap, status?: number): string {
  return llmProxyErrorBody("upstream_error", syntheticAliasClassifierMessage(status), {
    model: swap.alias,
    ...(isDisclosableAliasStatus(status) ? { code: status } : {}),
  });
}

/**
 * Error envelope for refusals an LLM proxy answers itself. One
 * body parses in every dialect: Anthropic's SDK keys on `type: "error"` +
 * `error.{type,message}`, the OpenAI family reads `error.{message,type}`.
 */
export function llmProxyErrorBody(
  type: string,
  message: string,
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({ type: "error", error: { type, message, ...extra } });
}

// An error frame is Anthropic's `{"type":"error"}`, an OpenAI-family top-level
// `error` object, or the OpenAI Responses nesting `{"response":{"error":{…}}}`.
// The `choices` guard keeps a hybrid frame that also carries generated content on
// the exact-field path, so content is never replaced.
function isSseErrorFrame(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  if (o["type"] === "error") return true;
  if (isPlainObject(o["error"]) && !("choices" in o)) return true;
  const response = o["response"];
  return isPlainObject(response) && isPlainObject(response["error"]);
}

/** The status an error frame reports as a number (Google, OpenRouter), as an alias may disclose it. */
function sseErrorStatus(obj: unknown): number | undefined {
  const error = (obj as { error?: { code?: unknown } | null }).error;
  const code = error?.code;
  return typeof code === "number" && code >= 400 && code < 600
    ? projectAliasUpstreamStatus(code)
    : undefined;
}

const SSE_DATA_LINE = /^data(?::|\r?$)/;
const SSE_NAMED_LINE = /^(?:event|id|retry)(?::|\r?$)/;

/** Whether SSE defines `line`: a field, a comment, or nothing but whitespace. */
const isSseLine = (line: string): boolean =>
  SSE_DATA_LINE.test(line) || SSE_NAMED_LINE.test(line) || /^(?::|\s*$)/.test(line);

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    return asRecordOrNull(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Streaming (SSE) transform: rewrite `model` real→alias in each event's data, and let
 * out only what SSE defines and the protocol's JSON. Anything else (a bare error body,
 * a proxy's HTML page, prose) may name the backing: ONE error frame stands for it.
 *
 * It works on whole events, held until their blank line as every client holds them,
 * because an error body can spread over several lines.
 */
export function createSseModelSwapStream(swap: ModelSwap): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let event: string[] = [];
  let namesEvents = false;
  let failed = false;

  /** What stands for `lines`, the last one being what follows the event's last newline. */
  function rewriteEvent(lines: string[]): string {
    const end = lines[0]!.endsWith("\r") ? "\r" : "";
    namesEvents ||= lines.some((line) => line.startsWith("event:"));
    const stray = lines.filter((line) => !isSseLine(line));
    const data = lines
      .filter((line) => SSE_DATA_LINE.test(line))
      .map((line) => line.slice("data:".length))
      .join("\n")
      .trim();
    const isEmpty = data === "" || data === "[DONE]";
    const frame = isEmpty ? null : parseRecord(data);

    if (stray.length > 0 || (!isEmpty && !frame)) {
      if (failed) return "";
      failed = true;
      const body = parseRecord([data, ...stray].join("\n")) ?? parseRecord(stray.join("\n"));
      // Google's SDK skips an error without a status, so an unread one is a failed hop.
      const status = (body && sseErrorStatus(body)) ?? ALIAS_COLLAPSED_TRANSIENT_UPSTREAM_STATUS;
      // Anthropic's clients read an event by its name; Google's reads only one that opens on `data:`.
      const name = namesEvents ? `event: error${end}\n` : "";
      return `${name}data: ${syntheticAliasErrorBody(swap, status)}${end}\n${end}\n`;
    }

    const kept = lines
      // A comment is free prose and a client reads none: only its arrival counts.
      .map((line) => (line.startsWith(":") ? `:${line.endsWith("\r") ? "\r" : ""}` : line))
      .filter((line) => !(SSE_NAMED_LINE.test(line) && line.includes(swap.real)));
    let rewritten: string | undefined;
    if (isSseErrorFrame(frame)) {
      // An error names the backing in free-form prose and carries no generated content.
      rewritten = syntheticAliasErrorBody(swap, sseErrorStatus(frame));
    } else if (data.includes(swap.real) || data.includes(`"modelVersion"`)) {
      rewriteModelRealToAlias(frame, swap);
      rewritten = JSON.stringify(frame);
    }
    if (rewritten === undefined) return kept.join("\n");
    const at = kept.findIndex((line) => SSE_DATA_LINE.test(line));
    const cr = kept[at]!.endsWith("\r") ? "\r" : "";
    const others = kept.filter((line) => !SSE_DATA_LINE.test(line));
    return others.toSpliced(at, 0, `data: ${rewritten}${cr}`).join("\n");
  }

  function takeLine(line: string): string {
    event.push(line);
    const ends = line === "" || line === "\r";
    // A comment between two events is a heartbeat, worth nothing late.
    const isHeartbeat = event.length === 1 && line.startsWith(":");
    if (!ends && !isHeartbeat) return "";
    const lines = [...event, ""];
    event = [];
    return rewriteEvent(lines);
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      const ready = lines.map(takeLine).join("");
      if (ready) controller.enqueue(encoder.encode(ready));
    },
    flush(controller) {
      const rest = rewriteEvent([...event, buffer + decoder.decode()]);
      if (rest) controller.enqueue(encoder.encode(rest));
    },
  });
}
