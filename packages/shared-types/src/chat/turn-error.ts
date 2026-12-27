// SPDX-License-Identifier: Apache-2.0

/**
 * Provider-neutral chat-turn error contract for the chat's inference engine.
 * Raw provider messages stay server-side; only this stable classification is
 * written to the transcript.
 */

import {
  classifyModelError,
  MODEL_ERROR_RETRYABLE_BY_CATEGORY,
  type ModelErrorReason,
} from "@appstrate/core/model-error";
import type { ChatTurnErrorCategory } from "@appstrate/core/chat-turn-metadata";

export interface ClientTurnError {
  category: ChatTurnErrorCategory;
  retryable: boolean;
  requestId?: string;
  /** The structured cause the provider named (`ModelErrorReason`); it picks the sentence only. */
  reason?: ModelErrorReason;
}

/** The shape `classifyModelError` extracts from prose (`@appstrate/core/model-error`). */
const REQUEST_ID = /^req_[A-Za-z0-9_-]+$/;

/** assistant-ui hands a thrown Error over as a plain `{ code, message }`. */
function messageFromError(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const { message } = error as { message?: unknown };
  return typeof message === "string" ? message : "";
}

/**
 * Status the error ENVELOPE carries, if any. Only the object shapes live here;
 * digging a status out of the message text is a classification rule and
 * belongs with the others in `@appstrate/core/model-error`.
 */
function statusFromError(error: unknown): number | undefined {
  if (error && typeof error === "object") {
    const value = error as { status?: unknown; statusCode?: unknown };
    const status = value.statusCode ?? value.status;
    if (typeof status === "number" && Number.isInteger(status)) return status;
  }
  return undefined;
}

/**
 * Classify a thrown/streamed turn failure for the CLIENT.
 *
 * The rules are not here — they are `classifyModelError`'s, shared with the run
 * surface so one provider string cannot get two verdicts. What is left is the
 * chat-specific part: unwrapping the error object, and keeping the raw text
 * server-side (only the category, the retry flag and the structured reason
 * cross the boundary).
 *
 * `turnRequestId` (the chat request's `Request-Id`) is the id reported when the upstream
 * envelope named none.
 */
export function classifyClientTurnError(error: unknown, turnRequestId?: string): ClientTurnError {
  const message = messageFromError(error).trim();
  const status = statusFromError(error);
  const classified = classifyModelError({
    message,
    ...(status !== undefined ? { status } : {}),
  });
  return classified.requestId || !turnRequestId
    ? classified
    : { ...classified, requestId: turnRequestId };
}

/**
 * Log fields for a failed turn: the chat request's own `requestId`, and the provider's
 * `upstreamRequestId` when the error the user sees names one.
 */
export function turnErrorLogIds(
  requestId: string | undefined,
  shown: ClientTurnError | undefined,
): { requestId?: string; upstreamRequestId?: string } {
  const upstream = shown?.requestId;
  return {
    ...(requestId ? { requestId } : {}),
    ...(upstream && upstream !== requestId ? { upstreamRequestId: upstream } : {}),
  };
}

/**
 * Why a send was refused before any turn started: the RFC 9457 answer of `POST /chat`, read off
 * the error the host's request threw (structurally: the module does not know the host's error
 * class). `undefined` for an error that carries no status.
 */
export interface TurnRefusal {
  status: number;
  code?: string;
  requestId?: string;
  /** RFC 9457 `errors`, unread: they name what the refusal is about, and may link its fix. */
  errors?: readonly unknown[];
}

export function turnRefusalOf(error: unknown): TurnRefusal | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { status, code, requestId, errors } = error as Record<string, unknown>;
  if (typeof status !== "number") return undefined;
  return {
    status,
    ...(typeof code === "string" && code ? { code } : {}),
    ...(typeof requestId === "string" && REQUEST_ID.test(requestId) ? { requestId } : {}),
    ...(Array.isArray(errors) ? { errors } : {}),
  };
}

/** A refused send's 429 (route rate limit, chat capacity), whatever its code: retryable. */
export function clientTurnErrorFromRateLimit(value: unknown): ClientTurnError | undefined {
  return turnRefusalOf(value)?.status === 429
    ? { category: "rate_limited", retryable: MODEL_ERROR_RETRYABLE_BY_CATEGORY.rate_limited }
    : undefined;
}

/** The request id of a refused send. */
export function problemRequestId(value: unknown): string | undefined {
  return turnRefusalOf(value)?.requestId;
}

/**
 * The refusal code a refused send carries, if it is one. Its `code` is the stable,
 * machine-readable half of the contract; its `detail` is English prose for API consumers and is
 * never shown in a localized UI, so the caller picks its own sentence.
 *
 * Only a REFUSAL carries a code worth displaying: 401/402/403/409 mean "you must act". Any other
 * status (a module failing closed with a 500) describes an internal fault the user can do nothing
 * about.
 */
export function refusalCode(value: unknown): string | undefined {
  const refusal = turnRefusalOf(value);
  if (!refusal) return undefined;
  const { status, code } = refusal;
  if (status !== 401 && status !== 402 && status !== 403 && status !== 409) return undefined;
  return code;
}
