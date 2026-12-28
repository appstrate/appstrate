// SPDX-License-Identifier: Apache-2.0

/**
 * Pure (React-free, unit-testable) helpers for interpreting MCP tool-call
 * results in a transcript.
 *
 * A tool `result` reaches us as a raw MCP `CallToolResult`
 * `{ content: [{ type:"text", text }] }`, a bare content array, or a JSON
 * string. `unwrapMcpResult` (`@appstrate/core/mcp-result`) peels those layers down
 * to the actual payload so the rest of the UI never has to know which shape arrived.
 */

import { asRecordOrNull } from "@appstrate/core/safe-json";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";
import { omitTurnBudgetNote } from "@appstrate/core/chat-turn-metadata";

/** Lifecycle phase of a tool call. */
export type ToolPhase = "running" | "success" | "error";

/** HTTP status carried by an unwrapped result, when present. */
export function httpStatusOf(unwrapped: unknown): number | undefined {
  const rec = asRecordOrNull(unwrapped);
  return typeof rec?.status === "number" ? rec.status : undefined;
}

/**
 * Whether an unwrapped payload represents a failure. `outcome` is telemetry,
 * never a result field: a rejected call arrives as a thrown `ProtocolError`, caught
 * by the `{ code, message }` branch below.
 */
function isErrorPayload(unwrapped: unknown): boolean {
  const rec = asRecordOrNull(unwrapped);
  if (!rec) return false;
  if (typeof rec.status === "number" && rec.status >= 400) return true;
  if (typeof rec.error === "string" && rec.error.length > 0) return true;
  // ProtocolError shape: { code:number, message:string }.
  if (typeof rec.code === "number" && typeof rec.message === "string") return true;
  return false;
}

/**
 * `unwrapMcpResult` of a result without the model's turn-budget note block. A reader of the tool's
 * own payload calls this; `unwrapMcpResult` direct is for readers of a raw result that never carries
 * the note block (run-launch and auth-offer extractors).
 */
export function unwrapToolResult(result: unknown): unknown {
  return unwrapMcpResult(omitTurnBudgetNote(result));
}

/**
 * What a tool result reads as in a call's detail: its payload, or, when it holds several text
 * blocks, all of them, one per line and JSON indented. {@link unwrapToolResult} keeps the payload
 * block alone, which would drop what a tool writes beside it (`api_call`'s status line).
 */
export function toolOutputOf(result: unknown): unknown {
  const visible = omitTurnBudgetNote(result);
  const content = Array.isArray(visible) ? visible : asRecordOrNull(visible)?.content;
  const texts = Array.isArray(content)
    ? content.flatMap((block) => {
        const part = asRecordOrNull(block);
        return part?.type === "text" && typeof part.text === "string" ? [part.text] : [];
      })
    : [];
  if (texts.length < 2) return unwrapMcpResult(visible);
  return texts
    .map((text) => {
      const payload = unwrapMcpResult(text);
      return typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
    })
    .join("\n");
}

/**
 * The output field of a tool result whose payload the turn kept out of the model's context, behind
 * a link: what {@link outcomePayloadOf} reads in place of its text, the link notice. Neither the
 * model (pi-ai serializes `content` alone) nor the replay (`buildTranscriptHistory`) reads it.
 */
export const LINKED_SUMMARY_FIELD = "linkedSummary";

/** What a call's outcome readers need of a linked payload: the bytes stay behind the link. */
export interface LinkedResultSummary {
  status?: number;
  error?: string;
}

const LINKED_SUMMARY_ERROR_MAX_CHARS = 500;

/**
 * The {@link LinkedResultSummary} of an unwrapped payload, read before it is linked: its HTTP status
 * and, when it failed, its message, bounded. `undefined` when it carries neither.
 */
export function linkedResultSummary(unwrapped: unknown): LinkedResultSummary | undefined {
  const status = httpStatusOf(unwrapped);
  const error = isErrorPayload(unwrapped) ? extractErrorMessage(unwrapped) : undefined;
  const summary: LinkedResultSummary = {
    ...(status !== undefined && { status }),
    ...(error && {
      error:
        error.length > LINKED_SUMMARY_ERROR_MAX_CHARS
          ? `${error.slice(0, LINKED_SUMMARY_ERROR_MAX_CHARS)}…`
          : error,
    }),
  };
  return Object.keys(summary).length > 0 ? summary : undefined;
}

/**
 * The payload a call's outcome (its phase, HTTP status, error message) is read from: a linked
 * result's {@link LinkedResultSummary}, else the result's own payload ({@link unwrapToolResult}).
 */
export function outcomePayloadOf(result: unknown): unknown {
  return asRecordOrNull(asRecordOrNull(result)?.[LINKED_SUMMARY_FIELD]) ?? unwrapToolResult(result);
}

/**
 * Whether a tool call's result says it failed, read through its unwrapped payload (HTTP ≥ 400, an
 * embedded `error`), so a failed call whose response is not flagged never reads as a success.
 */
export function toolResultFailed(result: unknown): boolean {
  return isErrorPayload(outcomePayloadOf(result));
}

// Message-bearing keys in priority order. RFC 9457 problem+json leads with
// `detail`/`title`; generic API errors use `message`/`error`; OAuth uses
// `error_description`.
const MESSAGE_KEYS = ["detail", "title", "message", "error", "error_description"];

function pickMessage(rec: Record<string, unknown> | null): string | undefined {
  if (!rec) return undefined;
  for (const k of MESSAGE_KEYS) {
    const v = rec[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

/** A JSON object written as text (a failure's error text), else null. */
function jsonRecordOf(text: string): Record<string, unknown> | null {
  if (!text.trimStart().startsWith("{")) return null;
  try {
    return asRecordOrNull(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Human-readable error message from an unwrapped failure payload. Looks at the
 * top level first, then at a nested `error` or `refusal` object, then digs into the HTTP `body` (the real error for a 4xx/5xx
 * lives there — e.g. a problem+json `{ title, detail }`), only falling back to
 * a bare `HTTP <status>` when nothing carries a message; a batch says what its first failure says.
 * A refusal's JSON error text is read for its message, never shown as JSON.
 */
export function extractErrorMessage(unwrapped: unknown): string | undefined {
  if (typeof unwrapped === "string") {
    const parsed = jsonRecordOf(unwrapped);
    return (parsed && extractErrorMessage(parsed)) ?? (unwrapped || undefined);
  }
  const rec = asRecordOrNull(unwrapped);
  if (!rec) return undefined;

  const direct = pickMessage(rec);
  if (direct) return extractErrorMessage(direct);
  const nested = pickMessage(asRecordOrNull(rec.error)) ?? pickMessage(asRecordOrNull(rec.refusal));
  if (nested) return nested;

  if (typeof rec.status === "number" && rec.status >= 400) {
    if (typeof rec.body === "string" && rec.body) return rec.body;
    const fromBody = pickMessage(asRecordOrNull(rec.body));
    if (fromBody) return fromBody;
    return `HTTP ${rec.status}`;
  }
  if (Array.isArray(rec.results)) {
    for (const entry of rec.results) {
      const message = asRecordOrNull(entry) && extractErrorMessage(entry);
      if (message) return message;
    }
  }
  return undefined;
}
