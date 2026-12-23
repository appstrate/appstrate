// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { UNBOUNDED_KEYWORDS } from "../src/sanitize.ts";
import { compiledBytes, evaluationsPerNode, type SchemaObject } from "../src/schema-cost.ts";

const cost = (schema: SchemaObject) => evaluationsPerNode(schema, UNBOUNDED_KEYWORDS);
const def = (name: string) => ({ $ref: `#/$defs/${name}` });
const repeat = <T>(count: number, item: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => item(index));
/** `depth` definitions, each applying the one below it twice through `twice`. */
const layered = (depth: number, twice: (ref: SchemaObject) => SchemaObject): SchemaObject => ({
  ...def(`d${depth}`),
  $defs: Object.fromEntries([
    ["d0", { type: "string" }],
    ...repeat(depth, (i) => [`d${i + 1}`, twice(def(`d${i}`))]),
  ]),
});

describe("evaluationsPerNode", () => {
  it("counts a shared target once per reference that applies it to a node", () => {
    const twice = (ref: SchemaObject) => ({ anyOf: [ref, ref] });
    expect(cost(layered(4, twice))).toBeGreaterThan(2 ** 5);
    expect(cost(layered(12, twice))).toBe(Infinity);
  });

  it("counts what several keywords apply to one node below", () => {
    expect(cost(layered(12, (ref) => ({ items: ref, contains: ref })))).toBe(Infinity);
    expect(
      cost(
        layered(12, (ref) => ({ allOf: [{ properties: { a: ref } }, { properties: { a: ref } }] })),
      ),
    ).toBe(Infinity);
    // Two properties are two nodes.
    expect(cost(layered(12, (ref) => ({ properties: { a: ref, b: ref } })))).toBeLessThan(8);
  });

  it("counts a child again for each branch beside it with children of its own", () => {
    const branch = { properties: { c: { type: "integer" } } };
    const nested = (branches: SchemaObject[]) =>
      layered(12, (ref) => ({ properties: { c: ref }, anyOf: branches }));
    expect(cost(nested([branch, branch]))).toBe(Infinity);
    expect(cost(nested([{ required: ["a"] }, { required: ["b"] }]))).toBeLessThan(16);
  });

  it("counts listed values", () => {
    const listed = { required: repeat(200, (i) => `k${i}`) };
    expect(cost(listed)).toBeGreaterThan(150);
    expect(cost({ allOf: [def("l"), def("l")], $defs: { l: listed } })).toBe(Infinity);
    // A string is converted for each number it is compared to.
    expect(cost({ enum: repeat(200, (i) => i) })).toBeGreaterThan(200);
    expect(cost({ enum: repeat(200, String) })).toBeLessThan(64);
  });

  it("counts the characters an error repeats: listed values, and the names on its path", () => {
    expect(cost({ const: "x".repeat(12_800) })).toBeGreaterThan(100);
    const under = (name: string) => cost({ properties: { [name]: { enum: repeat(40, String) } } });
    expect(under("x".repeat(1_280))).toBeGreaterThan(9 * under("x"));
  });

  it("counts the branches of a union again for each, a format in full", () => {
    const union = (count: number, branch: unknown) => cost({ anyOf: repeat(count, () => branch) });
    expect(union(128, false)).toBeGreaterThan(2.9 * 128);
    expect(union(10, { format: "date" })).toBeGreaterThan(100);
    expect(union(10, { type: "string" })).toBeLessThan(16);
  });

  /** For each keyword counted, a schema only that keyword makes costly. */
  const heavy = { enum: repeat(64, String) };
  const SAMPLES: SchemaObject = {
    ...Object.fromEntries(
      ["not", "if", "then", "else", "propertyNames", "contains", "items", "additionalItems"]
        .concat(["additionalProperties", "unevaluatedProperties", "unevaluatedItems"])
        .map((keyword) => [keyword, heavy]),
    ),
    ...Object.fromEntries(
      ["anyOf", "oneOf", "allOf", "prefixItems"].map((keyword) => [keyword, [heavy]]),
    ),
    ...Object.fromEntries(
      ["properties", "dependentSchemas"].map((keyword) => [keyword, { a: heavy }]),
    ),
    ...Object.fromEntries(
      ["$ref", "$dynamicRef", "$recursiveRef"].map((keyword) => [keyword, "#"]),
    ),
    ...Object.fromEntries(
      ["enum", "type", "required", "const"].map((keyword) => [keyword, heavy.enum]),
    ),
    format: "iri",
    multipleOf: 0.01,
  };
  /** Keywords read in constant time, or never. */
  const CONSTANT = new Set([
    ...["$schema", "$id", "id", "$defs", "definitions", "$vocabulary", "$comment", "$async"],
    ...["$dynamicAnchor", "$recursiveAnchor", "nullable", "title", "description", "default"],
    ...["deprecated", "readOnly", "writeOnly", "examples"],
    ...["contentMediaType", "contentEncoding", "contentSchema"],
    ...["maximum", "minimum", "exclusiveMaximum", "exclusiveMinimum", "maxLength", "minLength"],
    ...["maxItems", "minItems", "maxProperties", "minProperties", "maxContains", "minContains"],
  ]);

  it("covers every keyword the engine reads: counted, removed or constant", () => {
    const engines = [new Ajv(), new Ajv2019(), new Ajv2020()];
    const vocabulary = new Set(engines.flatMap(({ RULES }) => Object.keys(RULES.keywords)));
    expect(vocabulary.size).toBeGreaterThan(CONSTANT.size);
    const uncovered = [...vocabulary].filter(
      (keyword) =>
        !UNBOUNDED_KEYWORDS.has(keyword) &&
        !CONSTANT.has(keyword) &&
        !(keyword in SAMPLES && cost({ [keyword]: SAMPLES[keyword] }) > 16),
    );
    expect(uncovered).toEqual([]);
  });

  it.each<[string, SchemaObject]>([
    ["a recursive schema", { properties: { next: { $ref: "#" } } }],
    ["an anchor", { $ref: "#a", $defs: { a: { $anchor: "a" } } }],
    ["a dynamic reference", { $dynamicRef: "#/$defs/a", $defs: { a: {} } }],
    ["a remote reference", { $ref: "https://example.com/schema.json" }],
    ["a pointer that names nothing", def("none")],
    ["a pointer beside an embedded resource", { ...def("a"), $defs: { a: {}, b: { $id: "b" } } }],
    ["a removed keyword held in data", { $ref: "#/const", const: { uniqueItems: true } }],
  ])("puts %s over the budget", (_label, schema) => {
    expect(cost(schema)).toBe(Infinity);
  });
});

describe("compiledBytes", () => {
  const record = {
    properties: Object.fromEntries(repeat(100, (i) => [`f${i}`, { type: "string" }])),
  };
  const using = (count: number, ref: SchemaObject) => ({
    properties: Object.fromEntries(repeat(count, (i) => [`p${i}`, ref])),
    $defs: { record },
  });

  it("counts a target once per reference", () => {
    const target = JSON.stringify(record).length;
    const schema = using(5, def("record"));
    expect(compiledBytes(schema)).toBe(JSON.stringify(schema).length + 5 * target);
    expect(compiledBytes(using(100, def("record")))).toBe(Infinity);
  });

  it.each<[string, SchemaObject, boolean]>([
    ["a remote reference", { $ref: "https://example.com/schema.json" }, false],
    ["references that lead back to each other", { ...def("a"), $defs: { a: def("a") } }, false],
    ["a reference inside an embedded resource", { allOf: [{ $id: "a", $ref: "#/x" }] }, false],
    ["a pointer that names nothing", def("none"), true],
    ["a recursive schema", { properties: { next: { $ref: "#" } } }, true],
  ])("%s: whether the engine can be given it", (_label, schema, bounded) => {
    expect(Number.isFinite(compiledBytes(schema))).toBe(bounded);
  });

  it("is over the bound for a schema nested too deep to serialise", () => {
    let deep: SchemaObject = {};
    for (let i = 0; i < 200_000; i++) deep = { items: deep };
    expect(compiledBytes(deep)).toBe(Infinity);
  });
});
