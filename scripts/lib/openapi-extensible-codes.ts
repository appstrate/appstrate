// SPDX-License-Identifier: Apache-2.0

/**
 * §6c of `scripts/verify-openapi.ts` (here so a test reaches it): a response list item's `code`
 * is a set that grows, listed with `x-extensible-enum` (`apps/api/src/openapi/extensible-enum.ts`),
 * never `enum`; and never beside an `enum`, which oasdiff would still read as the closed list.
 */

import { resolveRef } from "./openapi-pointer.ts";

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `"VERB /path STATUS <pointer> — reason"`, sorted. */
export function checkExtensibleCodeLists(spec: unknown): string[] {
  const root = spec as Node;
  const gaps = new Set<string>();

  const visit = (schema: unknown, at: string, listItem: boolean, seen: ReadonlySet<string>) => {
    if (!isNode(schema)) return;
    if (typeof schema.$ref === "string") {
      const key = `${schema.$ref}|${listItem}`;
      if (seen.has(key)) return;
      const target = resolveRef(root, schema.$ref);
      if (target) visit(target, `${at} → ${schema.$ref}`, listItem, new Set([...seen, key]));
      return;
    }
    if ("x-extensible-enum" in schema) {
      const known = schema["x-extensible-enum"];
      if (!Array.isArray(known) || !known.every((v) => typeof v === "string")) {
        gaps.add(`${at} — x-extensible-enum is not a list of strings`);
      }
      if ("enum" in schema) gaps.add(`${at} — x-extensible-enum beside enum`);
    }
    for (const key of ["allOf", "anyOf", "oneOf"] as const) {
      const members = schema[key];
      if (Array.isArray(members)) {
        members.forEach((m, i) => visit(m, `${at}/${key}/${i}`, listItem, seen));
      }
    }
    for (const [name, property] of Object.entries((schema.properties ?? {}) as Node)) {
      if (listItem && name === "code" && isNode(property) && "enum" in property) {
        gaps.add(`${at}/code — a list item's code takes x-extensible-enum, not enum`);
      }
      visit(property, `${at}/${name}`, false, seen);
    }
    visit(schema.items, `${at}[]`, true, seen);
    visit(schema.additionalProperties, `${at}/*`, false, seen);
  };

  for (const [path, item] of Object.entries(root.paths as Record<string, Node>)) {
    for (const [verb, operation] of Object.entries(item)) {
      if (!isNode(operation) || !isNode(operation.responses)) continue;
      for (const [status, declared] of Object.entries(
        operation.responses as Record<string, Node>,
      )) {
        const response =
          typeof declared.$ref === "string" ? resolveRef(root, declared.$ref) : declared;
        for (const media of Object.values((response?.content ?? {}) as Record<string, Node>)) {
          visit(media.schema, `${verb.toUpperCase()} ${path} ${status}`, false, new Set());
        }
      }
    }
  }
  return [...gaps].sort();
}
