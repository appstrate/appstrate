// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one rule that bounds what a loop records of its own work: a model's text and reasoning,
 * a tool call's arguments, a tool's response, a stored row. A value over its byte budget is cut,
 * never dropped, and says so:
 *
 *   - a string keeps its head, cut on a UTF-8 boundary, and ends with `…(truncated, N bytes)`;
 *   - anything else is serialised to JSON and, over the budget, becomes the
 *     {@link TruncationMarker} (`{ __truncated, reason, bytes, limit, preview }`);
 *   - a value JSON cannot serialise becomes `{ __truncated, reason: "non_serialisable" }`.
 *
 * Every MCP image block (`{ type: "image", data: <base64> }`, at any depth) is summarised to
 * `{ type: "image", mimeType, bytes }` before the size check: base64 is useless in a record and
 * would otherwise fill the preview, hiding the text that follows it.
 *
 * The budget is the caller's argument; this module reads no environment.
 */

/**
 * Default budget (bytes) of a recorded tool argument or result. Sized for the tail of a stack
 * trace plus a few JSON blobs: 100 tool calls × 2 KB stays well under a stored row's budget.
 */
export const DEFAULT_TOOL_RESULT_BYTE_LIMIT = 2048;

/** Preview kept in a {@link TruncationMarker}, at most. */
const MARKER_PREVIEW_BYTES = 512;

/** What a value over its budget, or one JSON cannot serialise, is replaced with. */
export type TruncationMarker =
  | { __truncated: true; reason: "size"; bytes: number; limit: number; preview: string }
  | { __truncated: true; reason: "non_serialisable" };

/** Whether `value` is a {@link TruncationMarker}. */
export function isTruncationMarker(value: unknown): value is TruncationMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __truncated?: unknown }).__truncated === true
  );
}

/**
 * `value` within `limitBytes` by the rule above. Returns `value` itself when it fits and holds no
 * image block, or when it already is a {@link TruncationMarker}; null, undefined and non-object primitives are returned unchanged.
 */
export function boundContent(
  value: unknown,
  limitBytes: number = DEFAULT_TOOL_RESULT_BYTE_LIMIT,
): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return boundText(value, limitBytes);
  if (typeof value !== "object") return value;
  // Already a marker: bounding it again would wrap one in another.
  if (isTruncationMarker(value)) return value;
  let serialised: string;
  let imageSummarised = false;
  try {
    serialised = JSON.stringify(value, (_key, inner: unknown) => {
      if (isImageBlock(inner)) {
        imageSummarised = true;
        return { type: "image", mimeType: inner.mimeType, bytes: base64DecodedSize(inner.data) };
      }
      return inner;
    });
  } catch {
    return { __truncated: true, reason: "non_serialisable" } satisfies TruncationMarker;
  }
  if (serialised === undefined) return value;
  const byteLength = Buffer.byteLength(serialised, "utf8");
  if (byteLength <= limitBytes) return imageSummarised ? JSON.parse(serialised) : value;
  return {
    __truncated: true,
    reason: "size",
    bytes: byteLength,
    limit: limitBytes,
    preview: boundText(serialised, Math.min(MARKER_PREVIEW_BYTES, limitBytes)),
  } satisfies TruncationMarker;
}

/** `text` within `limitBytes` of UTF-8 (plus its suffix), cut on a code-point boundary. */
export function boundText(text: string, limitBytes: number): string {
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength <= limitBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let cut = limitBytes;
  // Back off continuation bytes (10xxxxxx) so the slice ends on a leading byte.
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return `${buf.subarray(0, cut).toString("utf8")}…(truncated, ${byteLength} bytes)`;
}

function isImageBlock(v: unknown): v is { type: "image"; data: string; mimeType?: unknown } {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { type?: unknown; data?: unknown };
  return o.type === "image" && typeof o.data === "string";
}

/** Decoded size of a base64 string, from its length and `=` padding (no decoding). */
function base64DecodedSize(b64: string): number {
  let pad = 0;
  if (b64.endsWith("==")) pad = 2;
  else if (b64.endsWith("=")) pad = 1;
  return Math.floor((b64.length * 3) / 4) - pad;
}
