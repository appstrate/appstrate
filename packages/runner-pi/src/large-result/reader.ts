// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The one reader of a text too large to hand the model whole: a large-result
 * link, a platform file, a skill file. It reads by range or by pattern.
 *
 * Unit: characters, i.e. UTF-16 code units, the length of a JavaScript string.
 * Lines were rejected because the texts this serves are often one line long (a
 * minified JSON body of several megabytes): a line-based range could not bound
 * what one read returns. An offset never splits a surrogate pair, and a range
 * that ends past its midpoint on a newline stops after that newline, so prose
 * and line-oriented text come back in whole lines.
 *
 * Pattern: a LITERAL, case-sensitive substring, never a regular expression. The
 * pattern comes from the model and the reader runs on the thread that serves
 * every loop, the chat and HTTP; a backtracking engine fed `(a+)+$` would stall
 * it. The search is Knuth-Morris-Pratt, linear in the text it scans whatever
 * the pattern, and each match costs at most its own context: the work of a read
 * is O(text + matches × (pattern + context)), with the text capped by the caller
 * ({@link MAX_SOURCE_BYTES}), the pattern by {@link MAX_PATTERN_CHARS} and the
 * matches by {@link MAX_PATTERN_MATCHES}.
 */

/** Default characters per read: the default inline cap (8 000 tokens) at 3.5 characters a token. */
export const DEFAULT_CHUNK_CHARS = 28_000;
/** The most characters one read returns. */
export const MAX_CHUNK_CHARS = 100_000;
export const MAX_PATTERN_CHARS = 1_000;
/** The most matches one pattern read reports. */
export const MAX_PATTERN_MATCHES = 100;
/** The largest source a caller should load to serve it by range or pattern. */
export const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
/** Characters of a long line shown on each side of a match. */
const MATCH_CONTEXT_CHARS = 200;
const NEWLINE = 0x0a;

export interface ResourceText {
  text: string;
  mimeType?: string;
}

export interface ChunkRequest {
  /** Where the range starts, or where the pattern search starts. Default 0. */
  offset?: number;
  /** Most characters returned. Default {@link DEFAULT_CHUNK_CHARS}. */
  limit?: number;
  /** A literal substring; when set, the read lists the lines that contain it. */
  pattern?: string;
}

export interface Chunk {
  /** The range's text, or one `line:offset: text` entry per match. */
  text: string;
  offset: number;
  /** Where the next read continues; `null` once the source is exhausted. */
  nextOffset: number | null;
  /** Characters in the whole source. */
  totalSize: number;
  mimeType?: string;
  pattern?: string;
  /** Matches reported by this read (pattern reads only). */
  matchCount?: number;
}

/** A request the reader refuses; its message is for the model. */
export class ChunkRequestError extends Error {
  override name = "ChunkRequestError";
}

/**
 * The JSON Schema properties of a chunked read, shared by every read tool so the
 * model is told the same thing at every door.
 */
export const CHUNK_REQUEST_PROPERTIES = {
  offset: {
    type: "integer",
    minimum: 0,
    description:
      "Character offset to start from (default 0). Continue a read with the `next_offset` the previous one returned.",
  },
  limit: {
    type: "integer",
    minimum: 1,
    maximum: MAX_CHUNK_CHARS,
    description: `Most characters to return (default ${DEFAULT_CHUNK_CHARS}).`,
  },
  pattern: {
    type: "string",
    minLength: 1,
    maxLength: MAX_PATTERN_CHARS,
    description:
      "Literal, case-sensitive text to find (not a regular expression). Returns one `line:offset: text` entry per match instead of a range; read around a match with its offset.",
  },
} as const;

/** Read `offset`, `limit` and `pattern` from tool arguments; throws {@link ChunkRequestError}. */
export function parseChunkRequest(args: Record<string, unknown>): ChunkRequest {
  const request: ChunkRequest = {};
  if (args.offset !== undefined) {
    if (!Number.isSafeInteger(args.offset) || (args.offset as number) < 0)
      throw new ChunkRequestError("`offset` must be a non-negative integer.");
    request.offset = args.offset as number;
  }
  if (args.limit !== undefined) {
    const limit = args.limit;
    if (
      !Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > MAX_CHUNK_CHARS
    )
      throw new ChunkRequestError(`\`limit\` must be an integer from 1 to ${MAX_CHUNK_CHARS}.`);
    request.limit = limit as number;
  }
  if (args.pattern !== undefined) {
    const pattern = args.pattern;
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS)
      throw new ChunkRequestError(
        `\`pattern\` must be a non-empty string of at most ${MAX_PATTERN_CHARS} characters.`,
      );
    request.pattern = pattern;
  }
  return request;
}

/** Whether a request names a range or a pattern, rather than the whole source. */
export function isChunkRequested(request: ChunkRequest): boolean {
  return (
    request.offset !== undefined || request.limit !== undefined || request.pattern !== undefined
  );
}

/** One read of `source`: a range, or the matches of a pattern. Throws {@link ChunkRequestError}. */
export function readChunk(source: ResourceText, request: ChunkRequest = {}): Chunk {
  const { text } = source;
  const offset = request.offset ?? 0;
  if (offset > text.length)
    throw new ChunkRequestError(
      `\`offset\` ${offset} is past the end of the resource (${text.length} characters).`,
    );
  const limit = Math.min(request.limit ?? DEFAULT_CHUNK_CHARS, MAX_CHUNK_CHARS);
  const base = {
    totalSize: text.length,
    ...(source.mimeType !== undefined && { mimeType: source.mimeType }),
  };
  return request.pattern === undefined
    ? { ...base, ...readRange(text, offset, limit) }
    : { ...base, ...findMatches(text, request.pattern, offset, limit) };
}

/** The wire form of a read's position, as tool results carry it. */
export function chunkSummary(uri: string, chunk: Chunk): Record<string, unknown> {
  return {
    uri,
    unit: "characters",
    offset: chunk.offset,
    next_offset: chunk.nextOffset,
    total_size: chunk.totalSize,
    ...(chunk.pattern !== undefined && { pattern: chunk.pattern, match_count: chunk.matchCount }),
  };
}

function readRange(text: string, from: number, limit: number) {
  const start = isLowSurrogate(text.charCodeAt(from)) ? from + 1 : from;
  let end = Math.min(text.length, start + limit);
  if (end < text.length) {
    const floor = start + Math.floor(limit / 2);
    let cut = end;
    while (cut > floor && text.charCodeAt(cut - 1) !== NEWLINE) cut--;
    if (cut > floor) end = cut;
    else if (isLowSurrogate(text.charCodeAt(end)) && end - 1 > start) end -= 1;
  }
  return {
    text: text.slice(start, end),
    offset: start,
    nextOffset: end < text.length ? end : null,
  };
}

function findMatches(text: string, pattern: string, from: number, limit: number) {
  const table = prefixTable(pattern);
  const entries: string[] = [];
  let used = 0;
  let line = 1;
  let counted = 0;
  let position = from;
  let nextOffset: number | null = null;
  for (;;) {
    const at = findLiteral(text, pattern, table, position);
    if (at < 0) break;
    if (entries.length === MAX_PATTERN_MATCHES) {
      nextOffset = at;
      break;
    }
    for (; counted < at; counted++) if (text.charCodeAt(counted) === NEWLINE) line++;
    const match = matchContext(text, at, pattern.length);
    const entry = `${line}:${at}: ${match.text}`;
    // The first match is reported whatever its size, so a read always makes progress.
    if (entries.length > 0 && used + entry.length + 1 > limit) {
      nextOffset = at;
      break;
    }
    entries.push(entry);
    used += entry.length + 1;
    position = match.next;
  }
  return {
    text: entries.join("\n"),
    offset: from,
    nextOffset,
    pattern,
    matchCount: entries.length,
  };
}

/**
 * The match's line, or the {@link MATCH_CONTEXT_CHARS} on each side of it when the line is longer,
 * and where the search resumes: after a line shown whole, so its other matches are not listed again.
 * Each scan is bounded by the context, never by the line.
 */
function matchContext(text: string, at: number, length: number): { text: string; next: number } {
  const floor = Math.max(0, at - MATCH_CONTEXT_CHARS);
  let start = at;
  while (start > floor && text.charCodeAt(start - 1) !== NEWLINE) start--;
  const ceiling = Math.min(text.length, at + length + MATCH_CONTEXT_CHARS);
  let end = at + length;
  while (end < ceiling && text.charCodeAt(end) !== NEWLINE) end++;
  const headCut = start > 0 && text.charCodeAt(start - 1) !== NEWLINE;
  const tailCut = end < text.length && text.charCodeAt(end) !== NEWLINE;
  if (headCut && isLowSurrogate(text.charCodeAt(start))) start += 1;
  if (tailCut && isLowSurrogate(text.charCodeAt(end))) end -= 1;
  let body = text.slice(start, end);
  if (!tailCut && body.endsWith("\r")) body = body.slice(0, -1);
  return {
    text: `${headCut ? "…" : ""}${body}${tailCut ? "…" : ""}`,
    next: tailCut ? at + length : end,
  };
}

/** Knuth-Morris-Pratt failure function: the longest proper border of each prefix. */
function prefixTable(pattern: string): Int32Array {
  const table = new Int32Array(pattern.length);
  let k = 0;
  for (let i = 1; i < pattern.length; i++) {
    const c = pattern.charCodeAt(i);
    while (k > 0 && c !== pattern.charCodeAt(k)) k = table[k - 1]!;
    if (c === pattern.charCodeAt(k)) k++;
    table[i] = k;
  }
  return table;
}

/** First index of `pattern` in `text` at or after `from`, or -1; never re-reads a character. */
function findLiteral(text: string, pattern: string, table: Int32Array, from: number): number {
  let k = 0;
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    while (k > 0 && c !== pattern.charCodeAt(k)) k = table[k - 1]!;
    if (c === pattern.charCodeAt(k)) k++;
    if (k === pattern.length) return i - pattern.length + 1;
  }
  return -1;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
