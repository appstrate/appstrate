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

  it.each([[""], [null]])("accepts %j as the value of a required field of text", (blank) => {
    expect(() =>
      assertLockedFieldsSatisfiable(SCHEMA, ["subject"], { subject: blank }),
    ).not.toThrow();
  });

  describe("of a file field", () => {
    const FILE = { type: "string", format: "uri", contentMediaType: "text/plain" } as const;
    const FILES = { type: "array", items: FILE } as const;
    const URI = "appfile://file_1";
    const lock = (field: object, value: unknown, required = ["doc"]) =>
      assertLockedFieldsSatisfiable(
        { type: "object", properties: { doc: field }, required },
        ["doc"],
        value === undefined ? {} : { doc: value },
      );

    it.each([
      ["a file", FILE, [undefined, null, ""]],
      ["a list of files", FILES, [undefined, null, [], [""], [null, ""]]],
      ["a list of files, whose default is empty", { ...FILES, default: [] }, [undefined, []]],
    ])("refuses a required one locked with no file: %s", (_, field, blanks) => {
      for (const blank of blanks) {
        const err = expectApiError(() => lock(field, blank), 400, "locked_required_field_empty");
        expect(err.param).toBe("locked_fields.doc");
      }
    });

    it("accepts one that holds a file, or that no launch has to give", () => {
      expect(() => lock(FILE, URI)).not.toThrow();
      expect(() => lock(FILES, ["", URI])).not.toThrow();
      expect(() => lock({ ...FILE, default: URI }, undefined)).not.toThrow();
      expect(() => lock(FILES, [], [])).not.toThrow();
    });
  });
});
