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

/**
 * What a reference names in `root`, for the one form every validator resolves alike: a plain JSON
 * pointer (`#`, `#/…`) in a schema that embeds no other resource (an `$id` below the root).
 * `undefined` for any other, and for a pointer that names nothing.
 */
function pointerResolver(root: SchemaObject, nodes: unknown[]): (ref: unknown) => unknown {
  const embeds = nodes.some(
    (node) => node !== root && isSchemaObject(node) && typeof node.$id === "string",
  );
  return (ref) => {
    if (embeds || typeof ref !== "string" || !/^#(\/[^%]*)?$/.test(ref)) return undefined;
    let target: unknown = root;
    for (const part of ref.split("/").slice(1)) {
      const name = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (typeof target !== "object" || target === null || !Object.hasOwn(target, name)) {
        return undefined;
      }
      target = (target as SchemaObject)[name];
    }
    return target;
  };
}

/**
 * Evaluations one node of a value may receive: 1 000 nodes that all fail hold an Apple M-series
 * core for at most about 350 ms in the agent loop's validator, and 80 ms in Ajv.
 */
const MAX_EVALUATIONS_PER_NODE = 256;

/** Entries of an `enum`, a `required`, … a validator goes through in the time of one evaluation. */
const ENTRIES_PER_EVALUATION = 4;

/** What a schema, with all it applies to the same node, costs that node and the costliest below. */
interface Cost {
  here: number;
  below: number;
}
const NONE: Cost = { here: 0, below: 0 };
const OVER: Cost = { here: Infinity, below: Infinity };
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
    if (!isSchemaObject(sub)) return NONE;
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
      ...valuesOf(sub.dependencies),
    ];
    for (const keyword of REFERENCE_KEYWORDS) {
      if (!(keyword in sub)) continue;
      const target = keyword === "$ref" ? resolve(sub.$ref) : undefined;
      if (target === undefined) return OVER;
      inPlace.push(target);
    }
    // A validator that coerces converts the children again for each branch that has its own.
    const conversions = 1 + branches.filter((branch) => costOf(branch).below > 0).length;
    const cost = {
      here: 1 + listedEntries(sub) / ENTRIES_PER_EVALUATION,
      below: worstChild(sub, (child) => most(costOf(child))) * conversions,
    };
    for (const applied of inPlace.map(costOf)) {
      cost.here += applied.here;
      cost.below += applied.below;
    }
    if (most(cost) > MAX_EVALUATIONS_PER_NODE) return OVER;
    costs.set(sub, cost);
    return cost;
  };
  return most(costOf(schema));
}

/**
 * The most evaluations a child of the node receives from `schema` alone. Its named properties, or
 * tuple positions, are different nodes; the other keywords can meet on one of them.
 */
function worstChild(schema: SchemaObject, costOf: (child: unknown) => number): number {
  const apart = [
    ...valuesOf(schema.properties),
    ...listOf(schema.prefixItems),
    ...listOf(schema.items),
  ];
  const together = [
    ...[schema.additionalProperties, schema.unevaluatedProperties, schema.propertyNames],
    ...[schema.items, schema.additionalItems, schema.unevaluatedItems, schema.contains],
  ];
  return (
    apart.reduce((worst: number, child) => Math.max(worst, costOf(child)), 0) +
    together.reduce((sum: number, child) => sum + costOf(child), 0)
  );
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function valuesOf(value: unknown): unknown[] {
  return isSchemaObject(value) ? Object.values(value) : [];
}

/** The values `schema` lists to compare a node with, and the properties it names. */
function listedEntries(schema: SchemaObject): number {
  const { enum: values, const: value, required, properties } = schema;
  const listed = [values, value, required].filter((list) => typeof list === "object");
  return boundedNodes(listed, Infinity)!.length - 1 + valuesOf(properties).length;
}

/** Bytes of one schema Ajv may compile, at 1 to 3 ms per KiB ({@link compiledBytes}). */
const MAX_COMPILED_BYTES = 64 * 1024;

/**
 * A bound on what compiling `schema` generates code for, in bytes; `Infinity` past
 * {@link MAX_COMPILED_BYTES} or the levels of {@link boundedNodes}. Ajv can inline the target of a
 * reference once per reference: at most the whole schema for one {@link pointerResolver} does not
 * follow.
 */
export function compiledBytes(schema: SchemaObject): number {
  const nodes = boundedNodes(schema, MAX_COMPILED_BYTES);
  if (nodes === undefined) return Infinity;
  const size = JSON.stringify(schema).length;
  const resolve = pointerResolver(schema, nodes);
  const sizes = new Map<unknown, number>([[undefined, size]]);
  let bytes = size;
  for (const node of nodes) {
    if (bytes > MAX_COMPILED_BYTES) return Infinity;
    if (!isSchemaObject(node)) continue;
    for (const keyword of REFERENCE_KEYWORDS) {
      if (!(keyword in node)) continue;
      const target = resolve(node[keyword]);
      if (!sizes.has(target)) sizes.set(target, JSON.stringify(target).length);
      bytes += sizes.get(target)!;
    }
  }
  return bytes > MAX_COMPILED_BYTES ? Infinity : bytes;
}
