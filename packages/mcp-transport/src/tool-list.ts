// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One reading of a `tools/list` page, shared by the server sync and the sidecar. A definition no
 * client can use is excluded with its reason, so a host reports it: an `inputSchema` that is not a
 * JSON object, or on 2026-07-28 an invalid `x-mcp-header` declaration (SEP-2243: MUST exclude).
 *
 * The header rule mirrors the v2 SDK's `scanXMcpHeaderDeclarations`, which its public entry
 * points do not export. It is applied here rather than left to the SDK's `listTools()` because
 * that walks every page itself, answers an empty list without asking a server that advertises no
 * `tools` capability, and writes to the console.
 */

import { isPlainObject } from "@appstrate/core/safe-json";
import { sanitiseDetail } from "./sanitize.ts";
import type { AppstrateTool } from "./surface.ts";

/** A listed tool no client can use, and why (one sanitised line). */
export interface ExcludedTool {
  name: string;
  reason: string;
}

/** A page as read: the usable tools, the cursor, and each tool excluded with its reason. */
export interface ToolListPage {
  tools: AppstrateTool[];
  nextCursor?: string;
  excluded: ExcludedTool[];
}

/**
 * Read a raw `tools/list` result. `applyHeaderRule` is true on a 2026-07-28 connection, where
 * the rule binds; a legacy connection carries no per-request headers. An entry without a name
 * cannot be reported by one, and is skipped.
 */
export function readToolListPage(
  result: { tools: unknown[]; nextCursor?: unknown },
  applyHeaderRule: boolean,
): ToolListPage {
  const page: ToolListPage = { tools: [], excluded: [] };
  for (const entry of result.tools) {
    if (!isPlainObject(entry) || typeof entry.name !== "string" || entry.name === "") continue;
    const fault = !isPlainObject(entry.inputSchema)
      ? "inputSchema is not a JSON object"
      : applyHeaderRule
        ? xMcpHeaderFault(entry.inputSchema)
        : undefined;
    if (fault === undefined) page.tools.push(entry as AppstrateTool);
    else page.excluded.push({ name: entry.name, reason: sanitiseDetail(fault) });
  }
  if (typeof result.nextCursor === "string" && result.nextCursor !== "") {
    page.nextCursor = result.nextCursor;
  }
  return page;
}

const X_MCP_HEADER_KEY = "x-mcp-header";
/** RFC 9110 §5.1 `token` (`1*tchar`). */
const RFC9110_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Parameter types permitted by SEP-2243. */
const PRIMITIVE_TYPES = new Set(["string", "integer", "boolean"]);
/** Subschema positions the `properties`-only chain must not pass through. */
const NON_REACHABLE_KEYWORDS = [
  "items",
  "prefixItems",
  "contains",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "patternProperties",
  "dependentSchemas",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "$defs",
  "definitions",
];
const OBJECT_VALUED_KEYWORDS = new Set([
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);

/** The first violated `x-mcp-header` constraint of a schema, or `undefined` when it has none. */
function xMcpHeaderFault(inputSchema: unknown): string | undefined {
  const seen = new Map<string, string>();
  const visit = (node: unknown, path: string[], reachable: boolean): string | undefined => {
    if (node === null || typeof node !== "object") return undefined;
    const schema = node as Record<string, unknown>;
    const at = path.length === 0 ? "<root>" : path.join(".");
    if (X_MCP_HEADER_KEY in schema) {
      if (!reachable || path.length === 0) {
        return `${at}: x-mcp-header is only permitted on properties reachable through 'properties' alone`;
      }
      const raw = schema[X_MCP_HEADER_KEY];
      if (typeof raw !== "string" || raw === "")
        return `${at}: x-mcp-header must be a non-empty string`;
      if (!RFC9110_TOKEN.test(raw)) return `${at}: x-mcp-header '${raw}' is not an RFC 9110 token`;
      const type = typeof schema.type === "string" ? schema.type : undefined;
      if (type === undefined || !PRIMITIVE_TYPES.has(type)) {
        return `${at}: x-mcp-header is only permitted on primitive-typed properties`;
      }
      const prior = seen.get(raw.toLowerCase());
      if (prior !== undefined) return `x-mcp-header '${raw}' is not unique (also '${prior}')`;
      seen.set(raw.toLowerCase(), raw);
    }
    const properties = schema.properties;
    if (properties !== null && typeof properties === "object") {
      for (const [key, child] of Object.entries(properties)) {
        const fault = visit(child, [...path, key], reachable);
        if (fault !== undefined) return fault;
      }
    }
    for (const keyword of NON_REACHABLE_KEYWORDS) {
      const sub = schema[keyword];
      if (sub === undefined) continue;
      const branches = Array.isArray(sub)
        ? sub
        : sub !== null && typeof sub === "object" && OBJECT_VALUED_KEYWORDS.has(keyword)
          ? Object.values(sub)
          : [sub];
      for (const branch of branches) {
        const fault = visit(branch, [...path, `<${keyword}>`], false);
        if (fault !== undefined) return fault;
      }
    }
    return undefined;
  };
  return visit(inputSchema, [], true);
}
