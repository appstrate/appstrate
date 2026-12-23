// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * One reading of a `tools/list` page, shared by every host and by the server sync, so the sync
 * never proposes a tool a run on the platform then drops. In either era, an entry is kept only when
 * a run can serve it: a `Tool` as its 2026-07-28 client reads one, with an input schema the model
 * can be given ({@link RunToolSchema}), and valid `x-mcp-header` declarations (SEP-2243: MUST
 * exclude). Any other is excluded with its reason. A client that validates results also excludes,
 * in its `listTools()`, a tool whose `outputSchema` does not compile.
 *
 * The header rule mirrors the v2 SDK's `scanXMcpHeaderDeclarations`, which its public entry
 * points do not export. It is applied here rather than left to the SDK's `listTools()` because
 * that walks every page itself, answers an empty list without asking a server that advertises no
 * `tools` capability, and writes to the console.
 */

import { ToolSchema } from "@modelcontextprotocol/core";
import { isPlainObject } from "@appstrate/core/safe-json";
import { z } from "zod";
import { sanitiseDetail } from "./sanitize.ts";
import type { AppstrateTool } from "./surface.ts";

/** A listed tool a run cannot serve, and why (one sanitised line). */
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
 * The SDK's `Tool` as the 2026-07-28 wire reads it (the SDK keeps that schema private): an
 * `inputSchema.$schema` string, no `execution`. `_meta` is left to sanitising, which repairs it.
 * Beyond that wire, `inputSchema.properties` must be an object and `required` an array of strings,
 * as JSON Schema has them: the input schema is handed to the model provider, which can refuse the
 * whole request over an invalid one.
 */
const RunToolSchema = ToolSchema.omit({ execution: true, _meta: true }).extend({
  inputSchema: ToolSchema.shape.inputSchema.extend({ $schema: z.string().optional() }),
});

/**
 * Read a raw `tools/list` result, each entry kept verbatim or excluded. An entry without a name
 * cannot be reported by one, and is skipped.
 */
export function readToolListPage(result: { tools: unknown[]; nextCursor?: unknown }): ToolListPage {
  const page: ToolListPage = { tools: [], excluded: [] };
  for (const entry of result.tools) {
    if (!isPlainObject(entry) || typeof entry.name !== "string" || entry.name === "") continue;
    const fault = definitionFault(entry);
    if (fault === undefined) page.tools.push(entry as AppstrateTool);
    else page.excluded.push({ name: entry.name, reason: sanitiseDetail(fault) });
  }
  // Opaque: an empty string is a cursor like any other.
  if (typeof result.nextCursor === "string") page.nextCursor = result.nextCursor;
  return page;
}

/** Why a run cannot serve the definition `entry`, or `undefined`. */
function definitionFault(entry: Record<string, unknown>): string | undefined {
  const parsed = RunToolSchema.safeParse(entry);
  if (!parsed.success) {
    return parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }
  return xMcpHeaderFault(entry.inputSchema);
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

/**
 * `inputSchema` reduced to the parameters declaring `x-mcp-header`, all a call reads of it to
 * mirror them (SEP-2243). Taken from the schema as listed: sanitising can drop the declarations.
 */
export function headerParameters(
  inputSchema: AppstrateTool["inputSchema"],
): AppstrateTool["inputSchema"] {
  const reduce = (schema: unknown): Record<string, unknown> | undefined => {
    if (!isPlainObject(schema)) return undefined;
    if (X_MCP_HEADER_KEY in schema) {
      return { type: schema.type, [X_MCP_HEADER_KEY]: schema[X_MCP_HEADER_KEY] };
    }
    if (!isPlainObject(schema.properties)) return undefined;
    const kept = Object.entries(schema.properties).flatMap(([name, property]) => {
      const reduced = reduce(property);
      return reduced ? [[name, reduced]] : [];
    });
    return kept.length > 0 ? { type: "object", properties: Object.fromEntries(kept) } : undefined;
  };
  return { ...reduce(inputSchema), type: "object" };
}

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
