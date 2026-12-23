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
 * {@link boundToolResult} is the variant for a tool's result read by its fields: its texts are cut
 * inside it, where the rule above would replace it whole.
 *
 * Bounding is idempotent at one budget: a marker, and a text this rule already cut at that budget,
 * are returned unchanged, so a value bounded by its producer and again by its store keeps the
 * original size. Each is recognised by its exact shape, never by a flag a model or a remote
 * runner could set on a value of any size.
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

/**
 * Whether `value` reads as a {@link TruncationMarker}: its flag. For a reader showing a value;
 * {@link boundContent} keeps a value unbounded only on its exact shape ({@link isExactMarker}).
 */
export function isTruncationMarker(value: unknown): value is TruncationMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __truncated?: unknown }).__truncated === true
  );
}

/**
 * Whether `value` is a marker as {@link boundContent} writes one: exactly its keys, and a `size`
 * marker's `preview` the cut of a `bytes`-long text at its preview budget. The flag alone is one a
 * model or a remote runner can set on a value of any size.
 */
function isExactMarker(value: unknown): value is TruncationMarker {
  if (!isTruncationMarker(value) || Array.isArray(value)) return false;
  const marker = value as Record<string, unknown>;
  const keys = Object.keys(marker).length;
  if (marker.reason === "non_serialisable") return keys === 2;
  if (marker.reason !== "size" || keys !== 5) return false;
  const { bytes, limit, preview } = marker;
  return (
    typeof limit === "number" &&
    Number.isInteger(limit) &&
    typeof bytes === "number" &&
    bytes > limit &&
    typeof preview === "string" &&
    cutSize(preview, Math.min(MARKER_PREVIEW_BYTES, limit)) === bytes
  );
}

/**
 * `value` within `limitBytes` by the rule above. Returns `value` itself when it fits and holds no
 * image block, or when it already is a {@link TruncationMarker}; null, undefined and non-object
 * primitives are returned unchanged.
 */
export function boundContent(
  value: unknown,
  limitBytes: number = DEFAULT_TOOL_RESULT_BYTE_LIMIT,
): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return boundText(value, limitBytes);
  if (typeof value !== "object") return value;
  // Already a marker: bounding it again would wrap one in another.
  if (isExactMarker(value)) return value;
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

/**
 * `text` within `limitBytes` of UTF-8 (plus its suffix), cut on a code-point boundary. A text this
 * rule already cut at `limitBytes` is returned unchanged: cut again, its suffix would report the
 * size of the cut, not of the original.
 */
export function boundText(text: string, limitBytes: number): string {
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength <= limitBytes) return text;
  if (isCutText(text, limitBytes)) return text;
  const buf = Buffer.from(text, "utf8");
  let cut = limitBytes;
  // Back off continuation bytes (10xxxxxx) so the slice ends on a leading byte.
  while (cut > 0 && ((buf[cut] ?? 0) & 0xc0) === 0x80) cut -= 1;
  return `${buf.subarray(0, cut).toString("utf8")}…(truncated, ${byteLength} bytes)`;
}

/** Room for the note {@link boundText} ends a cut text with. */
const CUT_NOTE_BYTES = 64;

/**
 * A tool's result within `limitBytes`, still a result: the longest text blocks of its `content`
 * give up their tail first, everything else is kept, so whoever reads the result by its fields
 * still can. One with too little text to cut, or with no `content`, follows {@link boundContent},
 * which replaces it by a marker.
 */
export function boundToolResult(result: unknown, limitBytes: number): unknown {
  const whole = boundContent(result, limitBytes);
  if (whole === result || !isExactMarker(whole) || whole.reason !== "size") return whole;
  const response = result as Record<string, unknown>;
  if (!Array.isArray(response.content)) return whole;
  const content: unknown[] = [...response.content];
  const texts = content
    .flatMap((block, index) =>
      isTextBlock(block) ? [{ index, block, bytes: jsonBytes(block.text) }] : [],
    )
    .sort((a, b) => b.bytes - a.bytes);
  let excess = whole.bytes - limitBytes;
  for (const { index, block, bytes } of texts) {
    // A shorter text would only grow by its note.
    if (excess <= 0 || bytes <= CUT_NOTE_BYTES) break;
    const kept = headBytesWithin(block.text, bytes - excess - CUT_NOTE_BYTES);
    const text = boundText(block.text, kept);
    content[index] = { ...block, text };
    excess -= bytes - jsonBytes(text);
  }
  return excess > 0 ? whole : boundContent({ ...response, content }, limitBytes);
}

function jsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8");
}

/**
 * The UTF-8 size of the longest head of `text` whose JSON is within `limitBytes`. Searched, not
 * derived from the text's size: quotes and line breaks take more room in JSON, and a result is
 * often JSON itself.
 */
function headBytesWithin(text: string, limitBytes: number): number {
  let low = 0;
  let high = Math.max(0, Math.min(text.length, limitBytes));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(text.slice(0, middle)) <= limitBytes) low = middle;
    else high = middle - 1;
  }
  return Buffer.byteLength(text.slice(0, low), "utf8");
}

/** The suffix of a cut text, read off its tail: a cut's suffix is far shorter than that. */
const CUT_SUFFIX = /…\(truncated, (\d{1,16}) bytes\)$/;
const CUT_SUFFIX_TAIL = 64;

/** Whether `text` is exactly a cut by {@link boundText} at `limitBytes`. */
export function isCutText(text: string, limitBytes: number): boolean {
  return cutSize(text, limitBytes) !== undefined;
}

/**
 * The original size of `text` when it is exactly a cut by {@link boundText} at `limitBytes`, else
 * `undefined`: its suffix names a size over the budget, and its body is the budget's head, less
 * the at most 3 continuation bytes a cut backs off. A text merely ending like a cut is not one.
 */
function cutSize(text: string, limitBytes: number): number | undefined {
  const tail = text.slice(-CUT_SUFFIX_TAIL);
  const match = CUT_SUFFIX.exec(tail);
  if (!match) return undefined;
  const original = Number(match[1]);
  const body = Buffer.byteLength(text.slice(0, text.length - match[0].length), "utf8");
  if (original <= limitBytes || body > limitBytes || body < limitBytes - 3) return undefined;
  return original;
}

function isTextBlock(v: unknown): v is { type: "text"; text: string } {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { type?: unknown; text?: unknown };
  return o.type === "text" && typeof o.text === "string";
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
