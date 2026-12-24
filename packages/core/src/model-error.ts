// SPDX-License-Identifier: Apache-2.0

/**
 * THE classifier for a failed model call — one rule set, every surface.
 *
 * The chat surface and the run surface both have to say what a provider
 * failure means. They used to answer with two different bodies of code (a
 * private cascade in the chat module; nothing at all on the run side, which
 * stamped raw text under a single `adapter_error`). These are those rules,
 * moved out so there is one.
 *
 * The agent SDK also classifies failed turns — `isRetryableAssistantError`,
 * two substring lists in `@earendil-works/pi-ai` — but it is NOT an input
 * here, and deliberately so. It answers a different question: "will the SDK's
 * own in-turn retry loop try again?", which is settled and over by the time
 * anything reads this classification. What this module's `retryable` means is
 * "if a human presses retry, might a NEW turn succeed?" — a 503 the SDK gave
 * up on after one attempt is often worth a manual retry a minute later.
 *
 * The two verdicts must still not drift into contradiction, so they are pinned
 * by a test rather than by a runtime handoff:
 * `packages/runner-pi/test/model-error-divergence.test.ts` runs both over a
 * corpus of real provider failure text and fails if a vendor bump moves a
 * pattern out from under these rules. Core cannot hold that test itself —
 * `@appstrate/core` may not import the agent SDK (`no-restricted-imports`, see
 * `docs/architecture/SUPPLY_CHAIN.md`), which is also why this module has no
 * vendor input to reconcile.
 */

import { namedQuotaScope } from "./model-quota.ts";
import { asRecordOrNull, isPlainObject } from "./safe-json.ts";

/**
 * Stable, provider-neutral class for a failed model call.
 *
 * These five are the whole vocabulary and adding a sixth is a contract change:
 * the values are PERSISTED (the `error_category` of a transcript's `error` and
 * `turn_end` steps) and a reader that meets an unknown
 * one has no sentence for it. In particular there is no separate class for an
 * account the provider refuses to serve — `credential_unavailable` already
 * covers "the provider account is dead", whatever made it dead, and its
 * user-facing sentence already says so.
 */
export type ModelErrorCategory =
  | "credential_unavailable"
  | "rate_limited"
  | "upstream_unavailable"
  | "invalid_request"
  | "unknown";

/**
 * "Can a fresh attempt succeed without changing the request?", answered from
 * the category alone.
 *
 * The category is the ONLY input on purpose. Every path that produces a
 * `retryable` — classifying a live failure, rebuilding one from a transient
 * stream marker, reading one back off a persisted turn — has the category and
 * nothing else in common, so deriving the flag from anything richer would let
 * those paths disagree about the same failed turn. Exported for exactly those
 * rebuild paths, and because its keys are the category set — the one place
 * membership can be tested at runtime.
 */
/** The category set as a runtime tuple — the persisted vocabulary (a run's `model_error_category`). */
export const MODEL_ERROR_CATEGORIES = [
  "credential_unavailable",
  "rate_limited",
  "upstream_unavailable",
  "invalid_request",
  "unknown",
] as const satisfies readonly ModelErrorCategory[];

export const MODEL_ERROR_RETRYABLE_BY_CATEGORY: Record<ModelErrorCategory, boolean> = {
  credential_unavailable: false,
  rate_limited: true,
  upstream_unavailable: true,
  invalid_request: false,
  unknown: true,
};

/**
 * A known cause of a failure, finer than its category.
 *
 * It sits BESIDE the category and never changes it: the category alone decides
 * `retryable` and the persisted vocabulary stays those five classes. A reason
 * lets a reader pick a sentence the category cannot carry.
 *
 * - `runtime_version_too_old`: the provider refuses the model for the client
 *   version the agent SDK announces (Anthropic's
 *   `error.details.error_code: "claude_code_version_too_old"` on a subscription
 *   credential). Only a platform release with a newer SDK clears it; neither a
 *   reconnection nor an identical retry does, and other models of the same
 *   credential keep working.
 * - `quota_exhausted`: the quota, the credit or the spend limit of the connection is used up. A new
 *   launch may be served by another connection. Only the text is read here: the loop that sends
 *   the request adds to it a quota that the reply told in its headers alone, as an exhausted
 *   Claude subscription does.
 */
export const MODEL_ERROR_REASONS = ["runtime_version_too_old", "quota_exhausted"] as const;

export type ModelErrorReason = (typeof MODEL_ERROR_REASONS)[number];

/** Provider `error.details.error_code` values, mapped to the reason they name. */
const REASON_BY_PROVIDER_ERROR_CODE: Readonly<Record<string, ModelErrorReason>> = {
  claude_code_version_too_old: "runtime_version_too_old",
};

export interface ModelErrorInput {
  /**
   * Raw provider text. Never leaves the server on the chat surface — only the
   * classification derived from it does.
   */
  message: string;
  /**
   * HTTP status, when the caller unwrapped one from the error envelope. Absent
   * callers lose nothing: a `[45]xx` in {@link message} is read as a fallback,
   * and either way the status outranks the prose it travelled with.
   */
  status?: number;
}

export interface ModelErrorClassification {
  category: ModelErrorCategory;
  retryable: boolean;
  /** Public platform request id, when the upstream envelope exposed one. */
  requestId?: string;
  /** The known cause the failure names (`modelErrorReason`), when it names one. */
  reason?: ModelErrorReason;
}

/** Status the message text admits to, when the caller did not supply one. */
function statusFromMessage(message: string): number | undefined {
  const matched = /\b([45]\d\d)\b/.exec(message);
  return matched ? Number(matched[1]) : undefined;
}

/**
 * The agent SDK's wording of a provider refusal: `<status> <JSON body>`. The status is an HTTP
 * one (100–599), the range `runs.model_error_status` accepts.
 * Google's client gives the body alone, or behind `got status: <status>. ` inside a stream.
 */
const PROVIDER_REFUSAL = /^(?:([1-5]\d\d) |got status: [^{]*\. )?(\{[\s\S]*\})$/;

const isErrorStatus = (code: unknown): code is number =>
  typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 600;

/** The JSON object of a provider refusal body, or undefined when it is not one. */
function refusalBody(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** {@link refusalBody}, out of the one Google's client nests it in when it is not sent as JSON. */
function unwrappedRefusalBody(text: string): Record<string, unknown> | undefined {
  const body = refusalBody(text);
  const wrapped = asRecordOrNull(body?.["error"])?.["message"];
  const inner = typeof wrapped === "string" ? refusalBody(wrapped) : undefined;
  return inner && isPlainObject(inner["error"]) ? inner : body;
}

/** The agent SDK's own sentence for a longer wait than it accepts, before the refusal if it has it. */
const REFUSED_WAIT = /^Server requested \d+s retry delay \(max: \d+s\)(?:\. |$)/;

function readProviderError(text: string) {
  const refusal = PROVIDER_REFUSAL.exec(text.trim().replace(REFUSED_WAIT, ""));
  const body = refusal ? unwrappedRefusalBody(refusal[2]!) : undefined;
  if (!refusal || !body) return undefined;

  const error = asRecordOrNull(body["error"]) ?? body;
  const code = error["code"];
  const reason = asRecordOrNull(error["details"])?.["error_code"];
  const sentence = error["message"] ?? body["message"];
  return {
    status: refusal[1] ? Number(refusal[1]) : isErrorStatus(code) ? code : undefined,
    reason:
      typeof reason === "string" &&
      Object.prototype.hasOwnProperty.call(REASON_BY_PROVIDER_ERROR_CODE, reason)
        ? REASON_BY_PROVIDER_ERROR_CODE[reason]
        : undefined,
    message: typeof sentence === "string" ? sentence.trim() || undefined : undefined,
    // Google words a throttle as it would a dead account: "check your plan and billing details".
    // A quota of 0 is one: the key's plan does not include the model, and no wait changes that.
    isGoogleThrottle:
      code === 429 &&
      error["status"] === "RESOURCE_EXHAUSTED" &&
      !(typeof sentence === "string" && /\blimit: 0\b/.test(sentence)),
  };
}

/** What the SDK's clients put before a refusal's body: `402 `, `402: `, `OpenAI API error (402): `. */
const REFUSAL_HEAD =
  /^(?:[^(){}]* API error \((\d{3})\): )?(?:(\d{3}):? )?(?:got status: [^{]*\. )?/;
/** The code of an error inside a started Responses stream, which the SDK writes before its sentence. */
const STREAMED_CODE = /^(?:Error Code )?([a-z_]+): /;
/**
 * The SDK's own sentence for any 429 of ChatGPT. Only the time left tells an exhausted quota from a
 * throttle: here, more than a minute.
 */
const CHATGPT_LIMIT =
  /^You have hit your ChatGPT usage limit(?: \([^)]*\))?\. Try again in ~(?![01] )\d+ min\.$/;

/**
 * Whether a failure's text says that the connection's quota is exhausted: by a provider's code, a
 * 402, or a sentence of the agent SDK's own. Never by a provider's prose.
 */
function tellsExhaustedQuota(text: string): boolean {
  if (CHATGPT_LIMIT.test(text)) return true;
  const wait = REFUSED_WAIT.exec(text)?.[0] ?? "";
  const refusal = text.slice(wait.length);
  const head = REFUSAL_HEAD.exec(refusal)!;
  const status = head[1] ?? head[2];
  const rest = refusal.slice(head[0].length);
  // The SDK adds a line of advice after the body of some refusals.
  const body = unwrappedRefusalBody(rest) ?? unwrappedRefusalBody(rest.split("\n", 1)[0]!);
  // The platform refuses a call its organization has no credits for as an RFC 9457 problem, a 402
  // too: that quota is not the connection's.
  if (typeof body?.["title"] === "string") return false;
  if (status === "402" || (wait && (status === undefined || status === "429"))) return true;
  const code = STREAMED_CODE.exec(refusal)?.[1];
  // Some clients keep the `error` object alone.
  return namedQuotaScope(body ? (body["error"] ?? body) : { code }) !== null;
}

/**
 * The reason a failure's text names. Read from structured codes, the HTTP status and the agent
 * SDK's own sentences — never from the provider's prose nor from the model id.
 */
export function modelErrorReason(message: string): ModelErrorReason | undefined {
  const text = message.trim();
  return (
    readProviderError(text)?.reason ?? (tellsExhaustedQuota(text) ? "quota_exhausted" : undefined)
  );
}

/**
 * A 4xx: the upstream's own verdict that re-sending the IDENTICAL request can
 * never succeed.
 *
 * The whole class is terminal, not just the handful of codes a model API
 * happens to document. The alias boundary
 * (`syntheticAliasClassifierMessage`, `./model-swap`) forwards fourteen
 * statuses into a sentence whose vendor prose has been replaced by the fixed
 * words "Upstream model error", so for `404` `405` `408` `409` `413` `415`
 * that sentence is the ONLY thing left to classify by — and reading it as
 * prose used to hand every one of them to the transient branch below on the
 * strength of the word "upstream". `413` is the case that makes it concrete:
 * an oversized prompt is unfixable by retrying, and it was being offered a
 * retry on the chat surface. The status is authoritative over the prose that surrounds it.
 *
 * Statuses this predicate ADDS to the terminal side beyond the forwardable
 * fourteen — `422` (Mistral's request-validation code), `431`, and every other
 * unnamed 4xx — get the same verdict for the same reason, which is also what
 * `projectAliasUpstreamStatus` already decided when it collapses an unknown
 * 4xx to `400`.
 */
function isTerminalRequestStatus(status: number | undefined): status is number {
  return status !== undefined && status >= 400 && status < 500;
}

/**
 * Classify one failed model call.
 *
 * The cascade is ordered by how much the caller can DO about the failure, not
 * by status: a dead credential and a throttle are read first, whatever code
 * carried them.
 *
 * Below those two, a KNOWN status wins over the prose around it — a 4xx is
 * terminal and a 5xx is transient — and the generic "upstream model error"
 * wrapper the platform puts around proxied failures only classifies a message
 * that carries no status at all. Without that ordering every proxied 4xx read
 * as a transient outage: see {@link isTerminalRequestStatus}.
 */
export function classifyModelError(input: ModelErrorInput): ModelErrorClassification {
  const message = input.message.trim();
  const normalized = message.toLowerCase();
  const provider = readProviderError(message);
  const status =
    input.status ??
    (isErrorStatus(provider?.status) ? provider.status : statusFromMessage(message));
  const requestId = /\b(req_[A-Za-z0-9_-]+)\b/.exec(message)?.[1];
  const reason = modelErrorReason(message);

  let category: ModelErrorCategory;
  if (provider?.isGoogleThrottle) {
    category = "rate_limited";
  } else if (
    status === 401 ||
    status === 402 ||
    status === 403 ||
    // Provider wording for an account the provider will no longer serve. It
    // lands on `credential_unavailable` with the auth failures on purpose:
    // both mean "this connection is dead until the operator acts on it", and
    // one class means one sentence to write and one branch to maintain.
    normalized.includes("insufficient balance") ||
    normalized.includes("insufficient credit") ||
    normalized.includes("billing") ||
    normalized.includes("api key") ||
    normalized.includes("authentication") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden") ||
    normalized.includes("credential")
  ) {
    category = "credential_unavailable";
  } else if (status === 429 || normalized.includes("rate limit")) {
    category = "rate_limited";
  } else if (isTerminalRequestStatus(status) || normalized.includes("invalid request")) {
    category = "invalid_request";
  } else if (
    (status !== undefined && status >= 500) ||
    // Reachable only with NO 4xx/5xx status in hand: every 4xx was taken by the
    // branch above and every 5xx by the clause beside this one. That ordering
    // is what keeps this substring from overriding a status — it may still
    // classify the status-LESS "Upstream model error", which is all it was
    // ever meant to do.
    normalized.includes("upstream model error")
  ) {
    category = "upstream_unavailable";
  } else {
    category = "unknown";
  }

  return {
    category,
    retryable: MODEL_ERROR_RETRYABLE_BY_CATEGORY[category],
    ...(requestId ? { requestId } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * A failed model call as a run keeps it: its class, the provider's HTTP status and the
 * provider's own sentence, each when the failure text carries one.
 */
export interface ModelFailure extends ModelErrorClassification {
  status?: number;
  providerMessage?: string;
}

/**
 * Read one failed model call's text ONCE, server-side, into what a reader branches on — so no
 * client parses the SDK's English. The status comes from the `<status> <body>` envelope, else
 * from the body's `error.code`, else from the text; the provider's sentence from the body.
 */
export function describeModelFailure(message: string, reportedCategory?: unknown): ModelFailure {
  const trimmed = message.trim();
  const provider = readProviderError(trimmed);
  const status = provider?.status ?? statusFromMessage(trimmed);
  const category = MODEL_ERROR_CATEGORIES.find((value) => value === reportedCategory);
  return {
    ...(category
      ? { category, retryable: MODEL_ERROR_RETRYABLE_BY_CATEGORY[category] }
      : classifyModelError({ message: trimmed, ...(status !== undefined ? { status } : {}) })),
    ...(status !== undefined ? { status } : {}),
    ...(provider?.message ? { providerMessage: provider.message } : {}),
  };
}
