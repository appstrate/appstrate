// SPDX-License-Identifier: Apache-2.0

/**
 * §6d of `scripts/verify-openapi.ts` (here so a test reaches it): the API reference and the MCP
 * `describe` tool show the spec's descriptions as they are, so every operation has one, and none
 * holds a paragraph longer than the documentation allows.
 */

import { linesOf, MAX_PARAGRAPH_WORDS, overlongParagraphs } from "./markdown.ts";

const VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);

/** One line per text, a text used at several places named at the first. Sorted. */
export function checkDescriptions(spec: { paths: Record<string, unknown> }): string[] {
  const gaps: string[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [verb, operation] of Object.entries(item as Record<string, object>)) {
      if (VERBS.has(verb) && !(operation as { description?: string }).description?.trim()) {
        gaps.push(`${verb.toUpperCase()} ${path}: no description`);
      }
    }
  }

  const places = new Map<string, string[]>();
  const visit = (node: unknown, at: string) => {
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "example" || key === "examples") continue;
      if (key !== "description" || typeof value !== "string") visit(value, `${at}/${key}`);
      else if (overlongParagraphs(linesOf(value)).length > 0) {
        places.set(value, [...(places.get(value) ?? []), at]);
      }
    }
  };
  visit(spec, "#");
  for (const [first, ...others] of places.values()) {
    const also = others.length > 0 ? ` (and ${others.length} more)` : "";
    gaps.push(`${first}${also}: paragraph of more than ${MAX_PARAGRAPH_WORDS} words`);
  }
  return gaps.sort();
}
