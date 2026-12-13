// SPDX-License-Identifier: Apache-2.0

/**
 * The oasdiff invocation behind `bun run detect:breaking`, run on fixture documents: the
 * gate builds its current document from the real source tree, so a breaking one is only
 * reachable through the helper. The first call downloads the pinned binary.
 *
 * The breaking table pins, across oasdiff bumps, the checks the gate relies on oasdiff to
 * rate `ERR`.
 */

import { beforeAll, describe, it, expect } from "bun:test";
import { compareWithOasdiff } from "../lib/oasdiff.ts";

type Op = Record<string, unknown>;

const PATH = "/api/things/{id}";

function spec(operation: Op, schemas: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Fixture", version: "1.0.0" },
    paths: { [PATH]: { post: { operationId: "postThing", ...operation } } },
    components: { schemas },
  };
}

const OK = { "200": { description: "OK" } };

function respondsWith(schema: Record<string, unknown>): Op {
  return {
    responses: { "200": { description: "OK", content: { "application/json": { schema } } } },
  };
}

function accepts(schema: Record<string, unknown>, required = true): Op {
  return {
    responses: OK,
    requestBody: { required, content: { "application/json": { schema } } },
  };
}

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  required,
  properties,
});

const BREAKING: [check: string, before: Op, after: Op][] = [
  [
    "request-body-added-required",
    { responses: OK },
    accepts(object({ name: { type: "string" } }, ["name"])),
  ],
  [
    "new-required-request-parameter",
    { responses: OK },
    {
      responses: OK,
      parameters: [{ name: "mode", in: "query", required: true, schema: { type: "string" } }],
    },
  ],
  [
    "new-required-request-property",
    accepts(object({})),
    accepts(object({ name: { type: "string" } }, ["name"])),
  ],
  [
    "request-property-type-changed",
    accepts(object({ size: { type: "string" } })),
    accepts(object({ size: { type: "integer" } })),
  ],
  [
    "request-property-enum-value-removed",
    accepts(object({ mode: { type: "string", enum: ["a", "b"] } })),
    accepts(object({ mode: { type: "string", enum: ["a"] } })),
  ],
  [
    "response-required-property-removed",
    respondsWith(object({ id: { type: "string" }, name: { type: "string" } }, ["id", "name"])),
    respondsWith(object({ id: { type: "string" } }, ["id"])),
  ],
  ["response-success-status-removed", { responses: OK }, { responses: { "201": OK["200"] } }],
];

describe("compareWithOasdiff", () => {
  beforeAll(async () => {
    await compareWithOasdiff(spec({ responses: OK }), spec({ responses: OK }));
  }, 120_000);

  it("passes identical documents", async () => {
    const doc = spec({ responses: OK });
    expect((await compareWithOasdiff(doc, doc)).breaking).toBe(false);
  });

  for (const [check, before, after] of BREAKING) {
    it(`fails on ${check}`, async () => {
      const result = await compareWithOasdiff(spec(before), spec(after));
      expect(result.breaking).toBe(true);
      expect(result.report).toContain(`[${check}]`);
    });
  }

  it("fails on an endpoint removed", async () => {
    const result = await compareWithOasdiff(spec({ responses: OK }), {
      ...spec({ responses: OK }),
      paths: {},
    });
    expect(result.breaking).toBe(true);
    expect(result.report).toContain("[api-path-removed-without-deprecation]");
  });

  it("passes a listed resource newly composed with allOf, which removes nothing", async () => {
    const thing = object({ id: { type: "string" }, name: { type: "string" } }, ["id", "name"]);
    const listing = (items: Record<string, unknown>) =>
      respondsWith(object({ data: { type: "array", items } }, ["data"]));
    const result = await compareWithOasdiff(
      spec(listing({ $ref: "#/components/schemas/Thing" }), { Thing: thing }),
      spec(
        listing({
          allOf: [
            { $ref: "#/components/schemas/Thing" },
            object({ extra: { type: "string" } }, ["extra"]),
          ],
        }),
        { Thing: thing },
      ),
    );
    expect(result.breaking).toBe(false);
  });
});
