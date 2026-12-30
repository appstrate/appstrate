// SPDX-License-Identifier: Apache-2.0

/** Unit tests for the write-time guard on the locks of an agent's input settings. */

import { describe, it, expect } from "bun:test";
import type { JSONSchemaObject } from "@appstrate/core/form";
import { ApiError } from "../../src/lib/errors.ts";
import { assertLockedFieldsSatisfiable } from "../../src/services/input-settings.ts";

const SCHEMA: JSONSchemaObject = {
  type: "object",
  properties: {
    tone: { type: "string", default: "neutral" },
    folder: { type: "string", default: "inbox" },
    limit: { type: "integer", default: 10 },
    subject: { type: "string" },
  },
  required: ["subject"],
};

/** Assert `fn` throws an `ApiError` with the given status + code, and return it. */
function expectApiError(fn: () => unknown, status: number, code: string): ApiError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ApiError);
  const err = caught as ApiError;
  expect(err.status).toBe(status);
  expect(err.code).toBe(code);
  return err;
}

describe("assertLockedFieldsSatisfiable", () => {
  it("refuses a required field locked with no value behind it", () => {
    const err = expectApiError(
      () => assertLockedFieldsSatisfiable(SCHEMA, ["subject"], {}),
      400,
      "locked_required_field_empty",
    );
    expect(err.message).toContain("subject");
  });

  it("accepts a required locked field that has an editor value", () => {
    expect(() =>
      assertLockedFieldsSatisfiable(SCHEMA, ["subject"], { subject: "fixed" }),
    ).not.toThrow();
  });

  it("accepts a required locked field satisfied by an author default", () => {
    const schema: JSONSchemaObject = {
      type: "object",
      properties: { tone: { type: "string", default: "neutral" } },
      required: ["tone"],
    };
    expect(() => assertLockedFieldsSatisfiable(schema, ["tone"], {})).not.toThrow();
  });

  it("accepts locking an optional field with no value", () => {
    expect(() => assertLockedFieldsSatisfiable(SCHEMA, ["folder"], {})).not.toThrow();
  });
});
