// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * What a third-party JSON Schema can cost the process that validates against it. Its size says
 * nothing of it: references that share their targets make a validator evaluate far more subschemas
 * than the schema holds, on the event loop every run shares, where no timeout can stop a
 * synchronous validation.
 */

export type SchemaObject = Record<string, unknown>;

export function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Levels of JSON a schema may have to be serialised, compiled or judged: each recurses on them. */
const MAX_SCHEMA_LEVELS = 256;

/**
 * The JSON nodes of `value`, `undefined` past `max` of them or {@link MAX_SCHEMA_LEVELS}. A node
 * serialises to a byte at least, so `max` can be a byte bound, checked without recursing.
 */
export function boundedNodes(value: unknown, max: number): unknown[] | undefined {
  const nodes: unknown[] = [];
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_SCHEMA_LEVELS || nodes.length + level.length > max) return undefined;
    for (const node of level) nodes.push(node);
    level = level.flatMap((node) =>
      typeof node === "object" && node !== null ? Object.values(node) : [],
    );
  }
  return nodes;
}

export const REFERENCE_KEYWORDS = ["$ref", "$dynamicRef", "$recursiveRef"] as const;

/** Keywords whose check can take several evaluations' time. */
export const SLOW_KEYWORDS = ["format", "multipleOf"] as const;

/**
 * What a reference names in `root`, for the one form every validator resolves alike: a plain JSON
 * pointer (`#`, `#/…`) in a schema that embeds no other resource (an `$id` below the root). Its
 * `target` is `undefined` when the pointer names nothing; any other form answers `undefined`.
 */
function pointerResolver(
  root: SchemaObject,
  nodes: unknown[],
): (ref: unknown) => { target: unknown } | undefined {
  const embeds = nodes.some(
    (node) => node !== root && isSchemaObject(node) && typeof node.$id === "string",
  );
  return (ref) => {
    if (embeds || typeof ref !== "string" || !/^#(\/[^%]*)?$/.test(ref)) return undefined;
    let target: unknown = root;
    for (const part of ref.split("/").slice(1)) {
      const name = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (typeof target !== "object" || target === null || !Object.hasOwn(target, name)) {
        return { target: undefined };
      }
      target = (target as SchemaObject)[name];
    }
    return { target };
  };
}

/**
 * Evaluations one node of a value may receive: 1 000 nodes that all fail hold an Apple M-series
 * core for at most about 170 ms in the agent loop's validator, which reports every failure.
 */
const MAX_EVALUATIONS_PER_NODE = 256;

/** Entries of an `enum`, a `type`, … a validator goes through in the time of one evaluation. */
const ENTRIES_PER_EVALUATION = 4;

/** Characters of a schema an error message quotes in the time of one evaluation. */
const QUOTED_PER_EVALUATION = 128;

/** Evaluations that cost what one `multipleOf`, or one of {@link SLOW_FORMATS}, can. */
const SLOW_KEYWORD_EVALUATIONS = 16;

/** Formats whose expression takes several times longer per character than the others'. */
const SLOW_FORMATS: ReadonlySet<unknown> = new Set([
  "iri",
  "iri-reference",
  "url",
  "uri-template",
  "idn-hostname",
]);

/** Branches of a union a validator checks, without reporting, in the time of one evaluation. */
const CHECKS_PER_EVALUATION = 64;

/**
 * What a schema, with all it applies to the same node, costs that node and the costliest below, the
 * part of it that `format` takes, and the characters its property names add to the longest path an
 * error reports.
 */
interface Cost {
  here: number;
  below: number;
  formats: number;
  path: number;
}
const NONE: Cost = { here: 0, below: 0, formats: 0, path: 0 };
const BOOLEAN: Cost = { here: 1, below: 0, formats: 0, path: 0 };
const OVER: Cost = { here: Infinity, below: Infinity, formats: 0, path: 0 };
const most = ({ here, below }: Cost) => Math.max(here, below);

/**
 * A bound on the evaluations any one node of a value receives from `schema`; `Infinity` past
 * {@link MAX_EVALUATIONS_PER_NODE}. It errs on the high side: every schema applied to a node is
 * taken to apply its costliest child to the same node below, and a recursive schema, or a
 * reference {@link pointerResolver} does not follow, is over the budget.
 *
 * `removed` names the keywords the caller took out because no count covers them: one a reference
 * still leads to, in data (`const`, `default`, …), is over the budget too.
 */
export function evaluationsPerNode(schema: SchemaObject, removed: ReadonlySet<string>): number {
  const nodes = boundedNodes(schema, Infinity);
  if (nodes === undefined) return Infinity;
  const resolve = pointerResolver(schema, nodes);
  const costs = new Map<SchemaObject, Cost>();

  const costOf = (sub: unknown): Cost => {
    if (!isSchemaObject(sub)) return sub === undefined ? NONE : BOOLEAN;
    const known = costs.get(sub);
    if (known !== undefined) return known;
    // Until it is known: what a schema that leads back to itself finds.
    costs.set(sub, OVER);
    if (Object.keys(sub).some((keyword) => removed.has(keyword))) return OVER;
    const branches = [...listOf(sub.anyOf), ...listOf(sub.oneOf)];
    const inPlace = [
      ...branches,
      ...listOf(sub.allOf),
      ...[sub.not, sub.if, sub.then, sub.else],
      ...valuesOf(sub.dependentSchemas),
    ];
    for (const keyword of REFERENCE_KEYWORDS) {
      if (!(keyword in sub)) continue;
      const found = keyword === "$ref" ? resolve(sub.$ref) : undefined;
      if (found?.target === undefined) return OVER;
      inPlace.push(found.target);
    }
    // A validator that coerces converts the children again for each branch that has its own.
    const conversions = 1 + branches.filter((branch) => costOf(branch).below > 0).length;
    const formats = formatCost(sub);
    const cost = {
      here: 1 + keywordCost(sub) + formats,
      below: worstChild(sub, (child) => most(costOf(child))) * conversions,
      formats: Math.max(
        formats,
        worstChild(sub, (child) => costOf(child).formats),
      ),
      path: longestPath(sub, (child) => costOf(child).path),
    };
    for (const applied of inPlace.map(costOf)) {
      cost.here += applied.here;
      cost.below += applied.below;
      cost.formats += applied.formats;
      cost.path = Math.max(cost.path, applied.path);
    }
    // One that coerces also checks the whole schema again for each branch it converts to: in less
    // time, for it reports nothing, but a `format` takes the same.
    const rechecks = 1 + branches.length / CHECKS_PER_EVALUATION;
    const formatRechecks = cost.formats * branches.length;
    cost.here = cost.here * rechecks + formatRechecks;
    cost.below = cost.below * rechecks + formatRechecks;
    cost.formats += formatRechecks;
    if (most(cost) > MAX_EVALUATIONS_PER_NODE) return OVER;
    costs.set(sub, cost);
    return cost;
  };
  const cost = costOf(schema);
  const evaluations = most(cost) * Math.max(1, cost.path / QUOTED_PER_EVALUATION);
  return evaluations > MAX_EVALUATIONS_PER_NODE ? Infinity : evaluations;
}

/**
 * The most evaluations a child of the node receives from `schema` alone. Its named properties, or
 * tuple positions, are different nodes; the other keywords can meet on one of them.
 */
function worstChild(schema: SchemaObject, costOf: (child: unknown) => number): number {
  const apart = [...valuesOf(schema.properties), ...tupleOf(schema)];
  return (
    apart.reduce((worst: number, child) => Math.max(worst, costOf(child)), 0) +
    meetingChildren(schema).reduce((sum: number, child) => sum + costOf(child), 0)
  );
}

/** The most characters property names add to the path of a node below, `pathOf` a child included. */
function longestPath(schema: SchemaObject, pathOf: (child: unknown) => number): number {
  const named = isSchemaObject(schema.properties) ? Object.entries(schema.properties) : [];
  return Math.max(
    0,
    ...named.map(([name, child]) => name.length + pathOf(child)),
    ...[...tupleOf(schema), ...meetingChildren(schema)].map(pathOf),
  );
}

const tupleOf = (schema: SchemaObject) => [...listOf(schema.prefixItems), ...listOf(schema.items)];

/** The subschemas of `schema` that can all apply to one child of a node. */
const meetingChildren = (schema: SchemaObject) => [
  ...[schema.additionalProperties, schema.unevaluatedProperties, schema.propertyNames],
  ...[Array.isArray(schema.items) ? undefined : schema.items, schema.additionalItems],
  ...[schema.unevaluatedItems, schema.contains],
];

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function valuesOf(value: unknown): unknown[] {
  return isSchemaObject(value) ? Object.values(value) : [];
}

/** What the keywords of `schema` itself cost: what they list, what their errors quote, and more. */
function keywordCost(schema: SchemaObject): number {
  const { type, enum: values, const: value, required, properties } = schema;
  const listed = [type, values, value].filter((list) => typeof list === "object");
  const held = boundedNodes(listed, Infinity)!;
  const entries =
    held.length -
    1 +
    // A string is read as a number again for each number it is compared to.
    held.filter((entry) => typeof entry === "number").length * (ENTRIES_PER_EVALUATION - 1) +
    valuesOf(properties).length +
    tupleOf(schema).length +
    // Each missing name is an error of its own.
    listOf(required).length * 3;
  const quoted = JSON.stringify([type, values, value, required]).length;
  return (
    entries / ENTRIES_PER_EVALUATION +
    Math.floor(quoted / QUOTED_PER_EVALUATION) +
    (schema.multipleOf === undefined ? 0 : SLOW_KEYWORD_EVALUATIONS)
  );
}

function formatCost({ format }: SchemaObject): number {
  if (format === undefined) return 0;
  return SLOW_FORMATS.has(format) ? SLOW_KEYWORD_EVALUATIONS : 1;
}

/** Bytes of one schema Ajv may compile, at 1 to 3 ms per KiB ({@link compiledBytes}). */
const MAX_COMPILED_BYTES = 32 * 1024;

/**
 * A bound on what compiling `schema` generates code for, in bytes; `Infinity` past
 * {@link MAX_COMPILED_BYTES} or the levels of {@link boundedNodes}. Ajv can inline the target of a
 * reference once per reference. It resolves one that leads back to itself, or some that
 * {@link pointerResolver} does not follow, until the stack is full: `Infinity` too.
 */
export function compiledBytes(schema: SchemaObject): number {
  const nodes = boundedNodes(schema, MAX_COMPILED_BYTES);
  if (nodes === undefined) return Infinity;
  const resolve = pointerResolver(schema, nodes);
  const sizes = new Map<unknown, number>([[undefined, 0]]);
  const settled = new Set<unknown>();
  let bytes = JSON.stringify(schema).length;
  for (const node of nodes) {
    if (bytes > MAX_COMPILED_BYTES) return Infinity;
    if (!isSchemaObject(node)) continue;
    if ("$dynamicRef" in node || "$recursiveRef" in node) return Infinity;
    const chain = new Set<unknown>();
    let last: unknown = node;
    while (isSchemaObject(last) && "$ref" in last && !settled.has(last)) {
      const found = resolve(last.$ref);
      if (found === undefined || chain.has(last)) return Infinity;
      chain.add(last);
      last = found.target;
    }
    for (const link of chain) settled.add(link);
    if (!("$ref" in node)) continue;
    const { target } = resolve(node.$ref)!;
    if (!sizes.has(target)) sizes.set(target, JSON.stringify(target).length);
    bytes += sizes.get(target)!;
  }
  return bytes > MAX_COMPILED_BYTES ? Infinity : bytes;
}
