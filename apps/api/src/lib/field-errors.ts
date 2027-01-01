// SPDX-License-Identifier: Apache-2.0

/** What a validator answers, as the entries of an RFC 9457 `errors[]`. */

import type { SchemaValidationResult } from "@appstrate/core/schema-validation";
import type { ValidationFieldError } from "./errors.ts";

/** Values judged by an agent's input schema, sent under `member`. */
export function inputFieldErrors(
  member: "input" | "values",
  errors: SchemaValidationResult["errors"],
): ValidationFieldError[] {
  return errors.map(({ field, message }) => ({
    field: field ? `${member}.${field}` : member,
    code: "invalid_input",
    title: "Invalid Input",
    message,
  }));
}

/**
 * Shared parser for the `"path: message"` error strings produced by
 * `@appstrate/core/validation` helpers (`validateManifest`,
 * `validateInlineManifest`, …).
 *
 * Both `services/authored-manifest.ts` and `services/inline-run-preflight.ts` ingest
 * these strings and need to fold them into RFC 9457 `ValidationFieldError`
 * entries. Keeping the split logic here avoids drift — the regex deliberately
 * anchors on a strict path-like prefix (alphanumerics, dots, brackets) so
 * messages containing `": "` (quoted regex patterns, nested examples) are
 * never truncated mid-string.
 */
const PATH_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_.[\]]*): (.+)$/s;

interface PathMessageParseOptions {
  /** `code` attached to every generated entry. */
  code: string;
  /** `title` attached to every generated entry. */
  title: string;
  /**
   * Prefix prepended to the parsed path. Use `"manifest."` when the raw
   * strings omit the top-level qualifier (e.g. direct output of
   * `validateManifest`). Leave empty when the caller already prefixes the
   * path upstream (e.g. `validateInlineManifest`).
   */
  fieldPrefix?: string;
}

/** Parse a single `"path: message"` string into a structured field error. */
export function parsePathMessage(raw: string, opts: PathMessageParseOptions): ValidationFieldError {
  const { code, title, fieldPrefix = "" } = opts;
  const match = PATH_PREFIX_RE.exec(raw);
  // No path-like prefix — the error is about the manifest as a whole.
  if (!match) return { field: "manifest", code, title, message: raw };
  return { field: `${fieldPrefix}${match[1]!}`, code, title, message: match[2]! };
}

/** Parse every `"path: message"` string in the array. */
export function parsePathMessages(
  errors: readonly string[],
  opts: PathMessageParseOptions,
): ValidationFieldError[] {
  return errors.map((raw) => parsePathMessage(raw, opts));
}
