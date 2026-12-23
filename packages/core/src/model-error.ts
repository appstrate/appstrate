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

import { asRecordOrNull } from "./safe-json.ts";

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
 * A structured cause the provider named for a failure, finer than its category.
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
 */
export const MODEL_ERROR_REASONS = ["runtime_version_too_old"] as const;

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
  /** The structured cause the provider's refusal body names, when it names a known one. */
  reason?: ModelErrorReason;
}

/** Status the message text admits to, when the caller did not supply one. */
function statusFromMessage(message: string): number | undefined {
  const matched = /\b([45]\d\d)\b/.exec(message);
  return matched ? Number(matched[1]) : undefined;
}

/** What a failure text's JSON body says of a provider's refusal. */
interface ProviderError {
  /** The HTTP status (100–599, the range `runs.model_error_status` accepts), when one is named. */
  status?: number;
  /** The provider's error object, or the body itself when it nests none. */
  error: Record<string, unknown>;
  /** The provider's own sentence. */
  message?: string;
}

/**
 * The texts the agent SDK gives a refusal whose JSON body it kept: `<status> <body>`, and from
 * Google's client the body alone, or behind `got status: <status>. ` for an error inside a stream.
 */
const PROVIDER_REFUSAL = /^(?:([1-5]\d\d) |got status: [^{]*\. )?(\{[\s\S]*\})$/;

const isErrorStatus = (code: unknown): code is number =>
  typeof code === "number" && Number.isInteger(code) && code >= 400 && code < 600;

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    return asRecordOrNull(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The one reader of a provider's error in a failure text; undefined for a text without a JSON body. */
function readProviderError(text: string): ProviderError | undefined {
  const refusal = PROVIDER_REFUSAL.exec(text.trim());
  let body = refusal ? jsonObject(refusal[2]!) : null;
  if (!refusal || !body) return undefined;
  // Google's client wraps a body not sent as `application/json`, which its streaming endpoint's
  // errors are not: the body is then the text of the wrapper's own `error.message`.
  const wrapped = asRecordOrNull(body["error"])?.["message"];
  const inner = typeof wrapped === "string" ? jsonObject(wrapped) : null;
  if (asRecordOrNull(inner?.["error"])) body = inner!;

  const error = asRecordOrNull(body["error"]) ?? body;
  const { code } = error;
  const status = refusal[1] ? Number(refusal[1]) : isErrorStatus(code) ? code : undefined;
  const sentence = error["message"] ?? body["message"];
  const message = typeof sentence === "string" ? sentence.trim() : "";
  return {
    ...(status !== undefined ? { status } : {}),
    error,
    ...(message ? { message } : {}),
  };
}

/**
 * Whether a provider's error is Google's structured throttle, a 429 `RESOURCE_EXHAUSTED`. Google
 * words a per-minute limit as an account out of quota ("check your plan and billing details"),
 * nearly OpenAI's sentence for one that is: only this status tells them apart.
 */
function isGoogleThrottle({ error }: ProviderError): boolean {
  return error["code"] === 429 && error["status"] === "RESOURCE_EXHAUSTED";
}

/**
 * The reason a refusal names in `error.details.error_code`. Read from that structured code only —
 * never from the provider's prose nor from the model id.
 */
export function modelErrorReason(message: string): ModelErrorReason | undefined {
  return reasonOf(readProviderError(message));
}

function reasonOf(provider: ProviderError | undefined): ModelErrorReason | undefined {
  const code = asRecordOrNull(provider?.error["details"])?.["error_code"];
  return typeof code === "string" &&
    Object.prototype.hasOwnProperty.call(REASON_BY_PROVIDER_ERROR_CODE, code)
    ? REASON_BY_PROVIDER_ERROR_CODE[code]
    : undefined;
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
 * carried them. Google's throttle comes before both, its wording being that of a
 * dead account ({@link isGoogleThrottle}).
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
  const reason = reasonOf(provider);

  let category: ModelErrorCategory;
  if (provider && isGoogleThrottle(provider)) {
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
 * client parses the SDK's English. The status and the provider's sentence come from its error
 * ({@link readProviderError}); a text without one has its status read off its words.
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
