// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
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
    const listed = { required: repeat(600, (i) => `k${i}`) };
    expect(cost(listed)).toBeGreaterThan(100);
    expect(cost({ allOf: [def("l"), def("l")], $defs: { l: listed } })).toBe(Infinity);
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

  it("counts a target once per reference, and the whole schema for one it cannot follow", () => {
    const target = JSON.stringify(record).length;
    const schema = using(5, def("record"));
    expect(compiledBytes(schema)).toBe(JSON.stringify(schema).length + 5 * target);
    const remote = using(5, { $ref: "https://example.com/schema.json" });
    expect(compiledBytes(remote)).toBe(6 * JSON.stringify(remote).length);
    expect(compiledBytes(using(100, def("record")))).toBe(Infinity);
  });

  it("is over the bound for a schema nested too deep to serialise", () => {
    let deep: SchemaObject = {};
    for (let i = 0; i < 200_000; i++) deep = { items: deep };
    expect(compiledBytes(deep)).toBe(Infinity);
  });
});
