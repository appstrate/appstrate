// SPDX-License-Identifier: Apache-2.0

/**
 * The text PostgreSQL stores: no NUL (refused by `text` and `jsonb`), no unpaired UTF-16 surrogate
 * (refused by `jsonb`). JSON carries both as escapes, so a request body can hold them.
 */

import { renderFieldPath, type ValidationFieldError } from "./api-errors.ts";

export const UNSTORABLE_TEXT_MESSAGE =
  "Must hold neither a NUL character nor an unpaired surrogate";

/** With the `u` flag a paired surrogate is one code point, so this matches the unpaired ones. */
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;

export function isStorableText(text: string): boolean {
  return !text.includes("\u0000") && !UNPAIRED_SURROGATE.test(text);
}

/** A value inside another, linked to it so that a path is built for the refused ones only. */
interface Visit {
  value: unknown;
  key?: string | number;
  parent?: Visit;
}

function fieldOf(visit: Visit): string {
  const path: (string | number)[] = [];
  for (let at: Visit | undefined = visit; at?.key !== undefined; at = at.parent) path.push(at.key);
  return renderFieldPath(path.reverse());
}

/**
 * One field error for each text of a JSON value that is not storable, object keys included.
 * `rootField` names the value itself, when it is the text at fault.
 */
export function unstorableTextErrors(value: unknown, rootField = "body"): ValidationFieldError[] {
  const refused: Visit[] = [];
  // A queue and no recursion: the caller chooses how deep the value nests.
  const queue: Visit[] = [{ value }];
  for (const visit of queue) {
    const { value, key } = visit;
    const texts = [value, key].filter((text) => typeof text === "string");
    if (!texts.every(isStorableText)) refused.push(visit);
    else if (value !== null && typeof value === "object")
      for (const [name, child] of Object.entries(value))
        queue.push({
          value: child,
          key: Array.isArray(value) ? Number(name) : name,
          parent: visit,
        });
  }
  return refused.map((visit) => ({
    field: fieldOf(visit) || rootField,
    code: "invalid_format",
    message: UNSTORABLE_TEXT_MESSAGE,
  }));
}
