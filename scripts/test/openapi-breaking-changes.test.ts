// SPDX-License-Identifier: Apache-2.0

/**
 * The comparison engine of `bun run detect:breaking`. The gate builds its current document
 * from the real source tree, so a breaking case is only reachable through the helper.
 *
 * The request-body cases are the ones the gate used to miss: `POST
 * /api/spaces/{id}/convert-to-team` gained a required `{ name }` body and was reported as
 * "0 breaking, 1 non-breaking", because the schema diff only ran when BOTH sides had a body.
 */

import { describe, it, expect } from "bun:test";
import { compareSpecs } from "../lib/openapi-breaking-changes.ts";

type Op = Record<string, unknown>;

const PATH = "/api/things/{id}/convert";
const LABEL = `POST ${PATH}`;

const OK = { "200": { description: "OK" } };

function specWith(op: Op, components: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Fixture", version: "1.0.0" },
    paths: { [PATH]: { post: { responses: OK, ...op } } },
    components,
  };
}

function jsonBody(schema: Record<string, unknown>, required?: boolean): Op {
  return {
    requestBody: {
      ...(required === undefined ? {} : { required }),
      content: { "application/json": { schema } },
    },
  };
}

const NAME_SCHEMA = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
};

function breaking(baseline: Op, current: Op): string[] {
  return compareSpecs(specWith(baseline), specWith(current))
    .filter((c) => c.level === "breaking")
    .map((c) => c.message);
}

function info(baseline: Op, current: Op): string[] {
  return compareSpecs(specWith(baseline), specWith(current))
    .filter((c) => c.level === "info")
    .map((c) => c.message);
}

describe("compareSpecs — request body presence", () => {
  it("reports a required request body added to an operation that had none", () => {
    expect(breaking({}, jsonBody(NAME_SCHEMA, true))).toEqual([
      `${LABEL}: required request body added — a request without a body is now rejected`,
    ]);
  });

  it("reports a request body that goes from optional to required", () => {
    expect(breaking(jsonBody(NAME_SCHEMA, false), jsonBody(NAME_SCHEMA, true))).toEqual([
      `${LABEL}: request body changed from optional to required — a request without a body is now rejected`,
    ]);
  });

  it("treats an absent `required` flag as optional, the OpenAPI default", () => {
    expect(breaking(jsonBody(NAME_SCHEMA), jsonBody(NAME_SCHEMA, true))).toEqual([
      `${LABEL}: request body changed from optional to required — a request without a body is now rejected`,
    ]);
  });

  it("resolves a request body given as a $ref to components/requestBodies", () => {
    const current = specWith(
      { requestBody: { $ref: "#/components/requestBodies/Convert" } },
      {
        requestBodies: {
          Convert: { required: true, content: { "application/json": { schema: NAME_SCHEMA } } },
        },
      },
    );
    const messages = compareSpecs(specWith({}), current)
      .filter((c) => c.level === "breaking")
      .map((c) => c.message);
    expect(messages).toEqual([
      `${LABEL}: required request body added — a request without a body is now rejected`,
    ]);
  });

  it("reports an optional request body added as non-breaking", () => {
    expect(breaking({}, jsonBody(NAME_SCHEMA, false))).toEqual([]);
    expect(info({}, jsonBody(NAME_SCHEMA, false))).toEqual([
      `${LABEL}: optional request body added`,
    ]);
  });

  it("reports a request body removed or made optional as non-breaking", () => {
    expect(breaking(jsonBody(NAME_SCHEMA, true), {})).toEqual([]);
    expect(info(jsonBody(NAME_SCHEMA, true), {})).toEqual([`${LABEL}: request body removed`]);
    expect(breaking(jsonBody(NAME_SCHEMA, true), jsonBody(NAME_SCHEMA, false))).toEqual([]);
    expect(info(jsonBody(NAME_SCHEMA, true), jsonBody(NAME_SCHEMA, false))).toEqual([
      `${LABEL}: request body changed from required to optional`,
    ]);
  });

  it("reports nothing when a required body stays required", () => {
    const op = jsonBody(NAME_SCHEMA, true);
    expect(compareSpecs(specWith(op), specWith(op))).toEqual([]);
  });
});

describe("compareSpecs — required properties of an existing request body", () => {
  const OPTIONAL_NAME = { type: "object", properties: { name: { type: "string" } } };

  it("reports a new required property", () => {
    expect(
      breaking(jsonBody({ type: "object", properties: {} }, true), jsonBody(NAME_SCHEMA, true)),
    ).toEqual([`${LABEL}: new required request field "name" added`]);
  });

  it("reports an existing property that becomes required", () => {
    expect(breaking(jsonBody(OPTIONAL_NAME, true), jsonBody(NAME_SCHEMA, true))).toEqual([
      `${LABEL}: request field "name" changed from optional to required`,
    ]);
  });

  it("reports both the body and the property when an optional body gains a required one", () => {
    expect(breaking(jsonBody(OPTIONAL_NAME, false), jsonBody(NAME_SCHEMA, true))).toEqual([
      `${LABEL}: request body changed from optional to required — a request without a body is now rejected`,
      `${LABEL}: request field "name" changed from optional to required`,
    ]);
  });

  it("checks every media type both sides accept, naming the non-JSON ones", () => {
    const multipart = (schema: Record<string, unknown>): Op => ({
      requestBody: { required: true, content: { "multipart/form-data": { schema } } },
    });
    expect(breaking(multipart({ type: "object", properties: {} }), multipart(NAME_SCHEMA))).toEqual(
      [`${LABEL} (multipart/form-data): new required request field "name" added`],
    );
  });

  it("reports a new optional property as non-breaking", () => {
    const base = jsonBody({ type: "object", properties: {} }, true);
    const curr = jsonBody(OPTIONAL_NAME, true);
    expect(breaking(base, curr)).toEqual([]);
    expect(info(base, curr)).toEqual([`${LABEL}: new optional request field "name" added`]);
  });
});
