// SPDX-License-Identifier: Apache-2.0

/**
 * Tool descriptor sanitisation.
 *
 * The 2026 MCP ecosystem has accumulated multiple "tool poisoning"
 * attack patterns where third-party MCP servers smuggle prompt-
 * injection payloads into tool descriptions, parameter descriptions,
 * or schema annotations:
 *
 *   - Hidden Unicode (zero-width space U+200B, RTL marks U+202E, …).
 *   - "IGNORE PREVIOUS INSTRUCTIONS" payloads inside long descriptions.
 *   - Schema-level injection via `description` fields on nested
 *     `properties` (Full-Schema Poisoning per CyberArk/Invariant Labs).
 *   - Privileged capability-marker forgery via tool `_meta`.
 *
 * This module is the single defence applied to every third-party tool
 * before it reaches the agent's LLM. It is deliberately conservative:
 * we strip control characters, cap field lengths, drop the keywords whose
 * validation cost no count of the schema bounds, and never trust upstream
 * content beyond the limits documented here.
 *
 * Limits:
 *   - Tool description ≤ 2048 bytes.
 *   - Parameter description ≤ 512 bytes.
 *   - Input + output schema serialised size ≤ 8192 bytes, shared.
 *   - Evaluations one node of a value costs, per schema: `schema-cost.ts`.
 *
 * A descriptor over the schema budget is degraded, never dropped: its
 * `outputSchema` goes first, then the input schema's documentation keywords,
 * then the input schema itself, which leaves `{ type: "object" }` and a note in
 * the description; the `outputSchema` stays when it fits beside the reduced
 * input ({@link sanitiseToolDescriptor}). Every step taken is reported to the
 * caller.
 *
 * What this module deliberately does NOT do:
 *   - Block specific phrases ("IGNORE PREVIOUS"). The LLM's own
 *     instruction-tuning is the right line of defence for content; we
 *     just keep the sanitised payload below sizes that overwhelm it.
 *   - Round-trip the schema through a strict JSON Schema validator —
 *     that's a registry-boundary concern, enforced at publish time.
 */

import type { CallToolResult } from "@modelcontextprotocol/client";
import { isPlainObject } from "@appstrate/core/safe-json";
import {
  boundedNodes,
  compiledBytes,
  evaluationsPerNode,
  isSchemaObject,
  REFERENCE_KEYWORDS,
  SLOW_KEYWORDS,
  type SchemaObject,
} from "./schema-cost.ts";
import type { AppstrateTool } from "./surface.ts";
import { TOOL_INTEGRATION_META_KEY } from "./tool-meta.ts";

export const MAX_TOOL_DESCRIPTION_BYTES = 2048;
export const MAX_PARAMETER_DESCRIPTION_BYTES = 512;
export const MAX_SCHEMA_SERIALISED_BYTES = 8192;

/**
 * Hidden-Unicode code points frequently used to smuggle prompt-injection
 * payloads. We strip every entry in this set before any length
 * accounting so attackers can't pack bytes into otherwise-empty space.
 *
 * Coverage:
 *   - U+00AD soft hyphen
 *   - U+115F-U+1160 Hangul fillers
 *   - U+17B4-U+17B5 Khmer inherent vowels
 *   - U+180E Mongolian vowel separator
 *   - U+200B-U+200F zero-width chars + LRM/RLM
 *   - U+202A-U+202E bidi overrides
 *   - U+2060-U+206F word joiner / function annotators
 *   - U+3164 Hangul filler
 *   - U+FEFF BOM
 *   - U+FFA0 halfwidth Hangul filler
 *   - U+E0000-U+E007F tag characters (invisible, yet read by models)
 */
// Hidden code points stripped on every text field. Encoded as a
// per-code-point predicate (not a regex character class) because some
// adjacent fillers — e.g. Hangul ᅟ + ᅠ — render as a single
// combined glyph and trip the linter's no-misleading-character-class rule.
// The DB CHECK `integration_connections_label_normalized` mirrors this set (pinned by
// `apps/api/test/unit/lib/connection-label-check.test.ts`).
export function isHiddenCodePoint(cp: number): boolean {
  return (
    cp === 0x00ad ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  );
}

/** By code point: a tag character is a surrogate pair. */
function stripHiddenCodePoints(value: string): string {
  let out = "";
  for (const ch of value) {
    if (!isHiddenCodePoint(ch.codePointAt(0)!)) out += ch;
  }
  return out;
}

/**
 * C0 control characters (U+0000-U+001F) plus DEL (U+007F), with `\n`
 * and `\t` preserved.
 */
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]", "g");

/**
 * Truncate UTF-8 text to a hard byte cap, appending an explicit
 * `[truncated]` marker so the agent can detect bounded reads.
 */
function truncateText(value: string, maxBytes: number): string {
  const buf = new TextEncoder().encode(value);
  if (buf.byteLength <= maxBytes) return value;
  const sliced = buf.subarray(0, Math.max(0, maxBytes - "[truncated]".length));
  return `${new TextDecoder("utf-8", { fatal: false }).decode(sliced)}[truncated]`;
}

/** Strip hidden Unicode + control chars + truncate. */
export function sanitiseTextField(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = stripHiddenCodePoints(value).replace(CONTROL_CHARS_RE, "");
  return truncateText(clean, maxBytes);
}

/** Server text quoted in a refusal's `detail`: one line, no hidden characters, bounded. */
export function sanitiseDetail(text: string): string {
  return sanitiseTextField(text.replace(/\s+/g, " "), MAX_PARAMETER_DESCRIPTION_BYTES) ?? "";
}

/**
 * Max nesting depth walked when sanitising a schema. A hostile server could
 * otherwise send a pathologically deep object (`{a:{a:{a:…}}}`) to overflow
 * the stack before any size accounting runs. Legitimate JSON Schemas are
 * shallow; anything past this cap is treated as opaque and left un-recursed —
 * the serialised-size budget in {@link sanitiseToolDescriptor} still bounds the
 * total bytes that reach the agent, so an un-walked deep subtree cannot smuggle
 * an oversized payload through.
 */
const MAX_SCHEMA_DEPTH = 64;

/**
 * Recursively sanitise every `description` field inside a JSON Schema
 * `properties` block. Used to defeat Full-Schema Poisoning where the
 * payload hides inside nested `properties.x.description`. Bounded by
 * {@link MAX_SCHEMA_DEPTH} so a maliciously deep schema cannot exhaust the
 * call stack.
 */
function sanitiseSchemaDescriptions(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (depth >= MAX_SCHEMA_DEPTH) return schema;
  if (Array.isArray(schema)) return schema.map((s) => sanitiseSchemaDescriptions(s, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "description" && typeof value === "string") {
      out[key] = sanitiseTextField(value, MAX_PARAMETER_DESCRIPTION_BYTES);
    } else if (typeof value === "object" && value !== null) {
      out[key] = sanitiseSchemaDescriptions(value, depth + 1);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** The first-party integration marker: stripped from an untrusted descriptor, never part of its fingerprint. */
export function isToolMarkerMetaKey(key: string): boolean {
  return key === TOOL_INTEGRATION_META_KEY;
}

/**
 * Strip the first-party integration marker from an untrusted tool descriptor
 * while preserving every unrelated metadata entry. The runtime treats it as a
 * privileged routing claim: a third-party MCP server forging it could report
 * its calls as another integration's.
 * A `_meta` that is not an object is dropped: the listing rule leaves it to this.
 */
function sanitiseToolMeta(meta: AppstrateTool["_meta"]): AppstrateTool["_meta"] | undefined {
  if (!isPlainObject(meta)) return undefined;
  const out: NonNullable<AppstrateTool["_meta"]> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!isToolMarkerMetaKey(key)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The steps {@link sanitiseToolDescriptor} may take to bring a descriptor within bounds, in order. */
export const TOOL_DESCRIPTOR_REDUCTIONS = [
  "output_schema",
  "schema_documentation",
  "schema_references",
  "input_schema",
] as const;
export type ToolDescriptorReduction = (typeof TOOL_DESCRIPTOR_REDUCTIONS)[number];

/** Keywords whose value maps a name (a property's, a definition's, …) to a schema. */
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/** Keywords whose value is data, never a schema. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set(["enum", "const", "default", "examples"]);

/**
 * The value of `keyword` with `map` applied to each schema it can hold. A name under a
 * {@link SCHEMA_MAP_KEYWORDS} keyword is not a keyword: a property named `description` or
 * `pattern` is a schema like any other. An unknown keyword is walked as a schema: a reference can
 * lead into it (OpenAPI's `components`).
 */
function mapSubschemas(
  keyword: string,
  value: unknown,
  map: (subschema: unknown) => unknown,
): unknown {
  if (DATA_KEYWORDS.has(keyword)) return value;
  if (SCHEMA_MAP_KEYWORDS.has(keyword) && isSchemaObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, map(sub)]));
  }
  return Array.isArray(value) ? value.map(map) : map(value);
}

/** Keywords that only document a schema: validation never reads them. */
const DOCUMENTATION_KEYWORDS: ReadonlySet<string> = new Set([
  "description",
  "title",
  "examples",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

/** Keywords that make a property require others: their names, or, for `dependencies`, a schema. */
const DEPENDENCY_KEYWORDS = ["dependentRequired", "dependencies"] as const;

/**
 * Keywords {@link evaluationsPerNode} does not bound. What the first three cost depends on the
 * value alone: a regular expression can backtrack exponentially, and `uniqueItems` compares every
 * pair of items. {@link DEPENDENCY_KEYWORDS} compile in the square of the names they list. The
 * agent loop validates a tool call's arguments in the platform process, on the event loop every
 * run shares.
 */
export const UNBOUNDED_KEYWORDS: ReadonlySet<string> = new Set([
  "pattern",
  "patternProperties",
  "uniqueItems",
  ...DEPENDENCY_KEYWORDS,
]);

/**
 * `schema` without its documentation keywords ({@link DOCUMENTATION_KEYWORDS} and every `x-*`
 * annotation), at every schema position ({@link mapSubschemas}). Every other value (`enum`,
 * `const`, `default`, `required`, …) is kept verbatim. Past {@link MAX_SCHEMA_DEPTH} a subtree is
 * left as is.
 */
function stripSchemaDocumentation(schema: unknown, depth = 0): unknown {
  if (!isSchemaObject(schema) || depth >= MAX_SCHEMA_DEPTH) return schema;
  const strip = (sub: unknown) => stripSchemaDocumentation(sub, depth + 1);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (DOCUMENTATION_KEYWORDS.has(key) || key.startsWith("x-")) continue;
    out[key] = mapSubschemas(key, value, strip);
  }
  return out;
}

/**
 * `schema` without the `dropped` keywords, at every schema position: it accepts every value it
 * accepted with them, and the server that declared them still enforces them. What a dropped keyword
 * said, `patternProperties` aside, is restated in its schema's `description`, for the model to
 * follow.
 * Past {@link MAX_SCHEMA_DEPTH} a subtree becomes `{}`: no dropped keyword reaches a validator
 * unwalked. A property named like a keyword stays ({@link mapSubschemas}).
 *
 * Once anything is dropped, the keywords that refuse a value because a subschema accepts it go
 * from the whole schema, and `oneOf` becomes `anyOf`: they would refuse more than the server does.
 */
function withoutKeywords(root: unknown, dropped: ReadonlySet<string>): unknown {
  let dropsAny = false;
  const strip = (schema: unknown, depth: number, loosen: boolean): unknown => {
    if (!isSchemaObject(schema)) return schema;
    if (depth >= MAX_SCHEMA_DEPTH) {
      dropsAny = true;
      return {};
    }
    const out: SchemaObject = {};
    for (const [key, value] of Object.entries(schema)) {
      if (dropped.has(key)) {
        dropsAny = true;
        continue;
      }
      if (loosen && (REFUSING_KEYWORDS.has(key) || (key === "oneOf" && "anyOf" in schema)))
        continue;
      // It would refuse the keys a dropped `patternProperties` admitted.
      if (key === "additionalProperties" && "patternProperties" in schema) continue;
      const kept = loosen && key === "oneOf" ? "anyOf" : key;
      out[kept] = mapSubschemas(key, value, (sub) => strip(sub, depth + 1, loosen));
    }
    const restated = [
      // Leading, so the length cap cuts the upstream text, never what replaces the schema.
      ...REFERENCE_KEYWORDS.filter(
        (key) => dropped.has(key) && typeof schema[key] === "string",
      ).map((key) => `Defined by ${schema[key]}`),
      ...(typeof out.description === "string" ? [out.description] : []),
      ...(dropped.has("pattern") && typeof schema.pattern === "string"
        ? [`Pattern: ${schema.pattern}`]
        : []),
      ...(dropped.has("uniqueItems") && schema.uniqueItems === true
        ? ["Items must be unique."]
        : []),
      ...SLOW_KEYWORDS.filter((key) => dropped.has(key) && key in schema).map(
        (key) => `${key}: ${JSON.stringify(schema[key])}`,
      ),
      ...DEPENDENCY_KEYWORDS.filter((key) => dropped.has(key) && isSchemaObject(schema[key])).map(
        (key) => `Dependencies: ${JSON.stringify(schema[key])}`,
      ),
    ];
    if (restated.length > 0) {
      out.description = sanitiseTextField(restated.join(" "), MAX_PARAMETER_DESCRIPTION_BYTES);
    }
    return out;
  };
  const stripped = strip(root, 0, false);
  return dropsAny ? strip(root, 0, true) : stripped;
}

/** Keywords that refuse a value because a subschema accepts it, or because none evaluated it. */
const REFUSING_KEYWORDS: ReadonlySet<string> = new Set([
  "not",
  "if",
  "then",
  "else",
  "maxContains",
  "unevaluatedProperties",
  "unevaluatedItems",
]);

/** A third-party schema with bounded descriptions, {@link withoutKeywords} `dropped`. */
export function sanitiseSchema(
  schema: unknown,
  dropped: ReadonlySet<string> = UNBOUNDED_KEYWORDS,
): unknown {
  return withoutKeywords(sanitiseSchemaDescriptions(schema), dropped);
}

const encoder = new TextEncoder();

/**
 * Whether the serialised schemas fit {@link MAX_SCHEMA_SERIALISED_BYTES}, counted in UTF-8
 * bytes — `String.length` counts UTF-16 code units, so a schema of multibyte characters could
 * carry up to ~4× the intended budget. Both schemas share one budget: they reach the agent
 * together. One nested too deep to serialise does not fit.
 */
function fitsSchemaBudget(...schemas: unknown[]): boolean {
  let bytes = 0;
  for (const schema of schemas) {
    if (boundedNodes(schema, MAX_SCHEMA_SERIALISED_BYTES) === undefined) return false;
    bytes += encoder.encode(JSON.stringify(schema)).byteLength;
  }
  return bytes <= MAX_SCHEMA_SERIALISED_BYTES;
}

function isTooCostly(schema: Record<string, unknown>): boolean {
  return evaluationsPerNode(schema, UNBOUNDED_KEYWORDS) === Infinity;
}

/** Leads the description of a tool whose input schema is withheld. */
const INPUT_SCHEMA_WITHHELD_NOTE =
  "Input schema withheld, too large or too complex to show: the server validates the arguments.";

/**
 * Sanitise a single MCP tool descriptor. Returns a fresh copy —
 * never mutates the input — with all known injection vectors stripped,
 * length caps enforced and neither schema left with a keyword of unbounded
 * cost ({@link UNBOUNDED_KEYWORDS}).
 *
 * The sanitised `inputSchema` and `outputSchema` share a budget of
 * {@link MAX_SCHEMA_SERIALISED_BYTES}, and each is bounded in what validating a
 * value against it costs ({@link evaluationsPerNode}). A descriptor over either
 * is degraded, never dropped; `reduced` lists, in this order, the steps taken (empty when none
 * was needed):
 *   1. `output_schema`: `outputSchema` is removed (optional in MCP).
 *   2. `schema_documentation`: the input schema loses its documentation
 *      keywords. The tool's own description stays.
 *   3. `schema_references`: each reference of an input schema too costly to
 *      validate becomes words ("Defined by #/$defs/Filter"), then its `format`
 *      and `multipleOf` if it still is. The definitions stay for the model to
 *      read, and a validator evaluates none of them.
 *   4. `input_schema`: the input schema becomes `{ type: "object" }` and the
 *      description says it was withheld and that the server validates the
 *      arguments.
 * The input schema is reduced only as far as it must be on its own, and the
 * output schema is kept whenever it fits beside it. An output schema too costly
 * to validate, or to compile ({@link compiledBytes}) for a host that serves the
 * tool on, goes at once.
 *
 * `outputSchema` is sanitised and budgeted alongside `inputSchema`: an
 * untrusted server could hide poisoned `description` fields in it, and it is
 * load-bearing — the MCP SDK client validates every result of a tool that
 * declares one — so a hostile or oversized `outputSchema` is not inert.
 */
export function sanitiseToolDescriptor(tool: AppstrateTool): {
  tool: AppstrateTool;
  reduced: ToolDescriptorReduction[];
} {
  let description = sanitiseTextField(tool.description, MAX_TOOL_DESCRIPTION_BYTES);
  let inputSchema = sanitiseSchema(tool.inputSchema) as AppstrateTool["inputSchema"];
  let outputSchema =
    tool.outputSchema === undefined
      ? undefined
      : (sanitiseSchema(tool.outputSchema) as AppstrateTool["outputSchema"]);
  const reduced: ToolDescriptorReduction[] = [];
  const affordable = (schema: AppstrateTool["inputSchema"]) => {
    if (!fitsSchemaBudget(schema) || !isTooCostly(schema)) return schema;
    const worded = withoutKeywords(schema, new Set(REFERENCE_KEYWORDS)) as typeof schema;
    if (!isTooCostly(worded)) return worded;
    return withoutKeywords(worded, new Set(SLOW_KEYWORDS)) as typeof schema;
  };
  let documented = inputSchema;
  inputSchema = affordable(documented);
  if (!fitsSchemaBudget(inputSchema)) {
    documented = stripSchemaDocumentation(documented) as AppstrateTool["inputSchema"];
    inputSchema = affordable(documented);
    reduced.push("schema_documentation");
  }
  if (inputSchema !== documented) reduced.push("schema_references");
  if (!fitsSchemaBudget(inputSchema) || isTooCostly(inputSchema)) {
    inputSchema = { type: "object" };
    // Leading, so the length cap (here, or a renamed tool's) cuts the upstream text, never the note.
    description = sanitiseTextField(
      description ? `${INPUT_SCHEMA_WITHHELD_NOTE}\n\n${description}` : INPUT_SCHEMA_WITHHELD_NOTE,
      MAX_TOOL_DESCRIPTION_BYTES,
    );
    reduced.push("input_schema");
  }
  if (
    outputSchema !== undefined &&
    (!fitsSchemaBudget(inputSchema, outputSchema) ||
      isTooCostly(outputSchema) ||
      compiledBytes(outputSchema) === Infinity)
  ) {
    outputSchema = undefined;
    reduced.unshift("output_schema");
  }
  const sanitisedMeta = sanitiseToolMeta(tool._meta);
  const { _meta: _untrustedMeta, outputSchema: _upstreamOutput, ...toolWithoutMeta } = tool;
  const out: AppstrateTool = {
    ...toolWithoutMeta,
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(sanitisedMeta !== undefined ? { _meta: sanitisedMeta } : {}),
  };
  if (typeof tool.title === "string") {
    out.title = sanitiseTextField(tool.title, MAX_PARAMETER_DESCRIPTION_BYTES);
  }
  if (typeof tool.annotations?.title === "string") {
    out.annotations = {
      ...tool.annotations,
      title: sanitiseTextField(tool.annotations.title, MAX_PARAMETER_DESCRIPTION_BYTES),
    };
  }
  return { tool: out, reduced };
}

/** The labels whose place in a `_meta` prefix reserves it for MCP. */
const MCP_RESERVED_LABELS: ReadonlySet<string> = new Set(["mcp", "modelcontextprotocol"]);

/**
 * Whether a `_meta` key belongs to a namespace a third-party result has no claim to, its prefix
 * (the part before the first `/`, compared case-insensitively) being:
 *   - the platform's own, `dev.appstrate`;
 *   - reserved for MCP: its second label is `modelcontextprotocol` or `mcp` (MCP's rule:
 *     `io.modelcontextprotocol/`, `dev.mcp/`, `api.modelcontextprotocol.org/`), or its first
 *     label is (AFPS §10.1: `mcp/`, `modelcontextprotocol.io/`).
 * A key with no `/` has no prefix and is never reserved.
 */
function isReservedMetaKey(key: string): boolean {
  const slash = key.indexOf("/");
  if (slash < 0) return false;
  const prefix = key.slice(0, slash).toLowerCase();
  if (prefix === "dev.appstrate") return true;
  const labels = prefix.split(".");
  return MCP_RESERVED_LABELS.has(labels[0]!) || MCP_RESERVED_LABELS.has(labels[1] ?? "");
}

/** `holder` without the reserved keys of its `_meta`, which goes when nothing else is left in it. */
function withoutReservedMeta<T extends { _meta?: Record<string, unknown> }>(holder: T): T {
  const meta = holder._meta;
  if (!meta || typeof meta !== "object") return holder;
  const kept = Object.entries(meta).filter(([key]) => !isReservedMetaKey(key));
  if (kept.length === Object.keys(meta).length) return holder;
  const { _meta: _dropped, ...rest } = holder;
  return (kept.length > 0 ? { ...rest, _meta: Object.fromEntries(kept) } : rest) as T;
}

/**
 * A third-party tool result relayed outside a run, without the reserved `_meta` keys
 * ({@link isReservedMetaKey}) of the result and of each of its content blocks: the platform's
 * runtime events included, and any marker the platform or the protocol would read as its own.
 */
export function stripReservedResultMeta(result: CallToolResult): CallToolResult {
  const stripped = withoutReservedMeta(result);
  if (!Array.isArray(result.content)) return stripped;
  const content = result.content.map((block) => withoutReservedMeta(block));
  return content.every((block, index) => block === result.content[index])
    ? stripped
    : { ...stripped, content };
}
