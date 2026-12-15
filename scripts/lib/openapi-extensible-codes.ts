// SPDX-License-Identifier: Apache-2.0

/**
 * The code-list rule of `scripts/verify-openapi.ts` §6c (here so a test reaches it). A response
 * list item's `code` (`warnings[]`, `errors[]`, `integrations_unbound[]` …) names a warning or a
 * diagnostic, a set that grows: it lists its values with `x-extensible-enum`, never `enum`
 * (`apps/api/src/openapi/extensible-enum.ts`). And `x-extensible-enum` stands alone: beside an
 * `enum`, oasdiff still reads the closed list and every new value is a break.
 */

import { OPERATION_VERBS, resolveRef } from "./openapi-pointer.ts";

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
    if (isNode(schema.properties)) {
      for (const [name, property] of Object.entries(schema.properties)) {
        if (listItem && name === "code" && isNode(property) && "enum" in property) {
          gaps.add(`${at}/code — a list item's code takes x-extensible-enum, not enum`);
        }
        visit(property, `${at}/${name}`, false, seen);
      }
    }
    if (schema.items !== undefined) visit(schema.items, `${at}[]`, true, seen);
    if (isNode(schema.additionalProperties)) {
      visit(schema.additionalProperties, `${at}/*`, false, seen);
    }
  };

  const paths = isNode(root.paths) ? root.paths : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!isNode(item)) continue;
    for (const verb of OPERATION_VERBS) {
      const operation = item[verb];
      if (!isNode(operation) || !isNode(operation.responses)) continue;
      for (const [status, declared] of Object.entries(operation.responses)) {
        const response =
          isNode(declared) && typeof declared.$ref === "string"
            ? resolveRef(root, declared.$ref)
            : declared;
        if (!isNode(response) || !isNode(response.content)) continue;
        for (const media of Object.values(response.content)) {
          if (!isNode(media)) continue;
          visit(media.schema, `${verb.toUpperCase()} ${path} ${status}`, false, new Set());
        }
      }
    }
  }
  return [...gaps].sort();
}
