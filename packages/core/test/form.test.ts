// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  asJSONSchemaObject,
  fileFieldLimits,
  fileMatchesAccept,
  fileRefusal,
  getOrderedKeys,
  isFileField,
  isMultipleFileField,
  isSecretField,
  mapAfpsToRjsf,
  authorDefaults,
  type JSONSchema7,
  type JSONSchemaObject,
  type SchemaWrapper,
} from "../src/form.ts";

describe("isSecretField", () => {
  it("is what the schema marks `writeOnly` or `format: password`, whatever its name", () => {
    expect(isSecretField({ type: "string", writeOnly: true })).toBe(true);
    expect(isSecretField({ type: "string", format: "password" })).toBe(true);
    expect(isSecretField({ type: "string" })).toBe(false);
    expect(isSecretField({ type: "string", writeOnly: false, format: "uri" })).toBe(false);
  });
});

describe("isFileField / isMultipleFileField", () => {
  it("detects a single-file field", () => {
    expect(
      isFileField({ type: "string", format: "uri", contentMediaType: "application/pdf" }),
    ).toBe(true);
    expect(isFileField({ type: "string", format: "uri" })).toBe(false);
    expect(isFileField({ type: "string" })).toBe(false);
  });

  it("detects a multiple-file field", () => {
    const prop = {
      type: "array" as const,
      items: { type: "string" as const, format: "uri", contentMediaType: "image/png" },
    };
    expect(isFileField(prop)).toBe(true);
    expect(isMultipleFileField(prop)).toBe(true);
  });

  // An array field must never render a single-file picker.
  it("agrees with isFileField on an array whose items declare an EMPTY contentMediaType", () => {
    const prop = {
      type: "array" as const,
      items: { type: "string" as const, format: "uri", contentMediaType: "" },
    };
    expect(isFileField(prop)).toBe(true);
    expect(isMultipleFileField(prop)).toBe(true);

    const { uiSchema } = mapAfpsToRjsf({
      schema: { type: "object", properties: { docs: prop } },
    });
    expect(uiSchema.docs).toMatchObject({ "ui:widget": "file", "ui:options": { multiple: true } });
  });

  // Control: the two must also agree the OTHER way. An array of plain URIs
  // declares no `contentMediaType` at all, so neither predicate may fire —
  // without this half the assertion above passes for a predicate that
  // returned `true` unconditionally.
  it("agrees with isFileField on an array of plain URIs (no contentMediaType)", () => {
    const prop = {
      type: "array" as const,
      items: { type: "string" as const, format: "uri" },
    };
    expect(isFileField(prop)).toBe(false);
    expect(isMultipleFileField(prop)).toBe(false);

    const { uiSchema } = mapAfpsToRjsf({
      schema: { type: "object", properties: { links: prop } },
    });
    expect(uiSchema.links).toBeUndefined();
  });
});

describe("getOrderedKeys", () => {
  const schema: JSONSchemaObject = {
    type: "object",
    properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
  };

  it("returns all keys when no order given", () => {
    expect(getOrderedKeys(schema)).toEqual(["a", "b", "c"]);
  });

  it("honors property_order and appends unlisted keys", () => {
    expect(getOrderedKeys(schema, ["c", "a"])).toEqual(["c", "a", "b"]);
  });
});

describe("authorDefaults", () => {
  const schema: JSONSchemaObject = {
    type: "object",
    properties: {
      name: { type: "string", default: "anon" },
      count: { type: "integer" },
      enabled: { type: "boolean", default: false },
      tags: { type: "array", default: [] },
      note: { type: "string", default: "" },
      explicit_null: { type: "string", default: null },
    },
    required: ["count"],
  };

  it("returns only the properties that declare a `default`", () => {
    expect(authorDefaults(schema)).toEqual({
      name: "anon",
      enabled: false,
      tags: [],
      note: "",
      explicit_null: null,
    });
  });

  it("leaves a property without a `default` absent rather than null", () => {
    expect("count" in authorDefaults(schema)).toBe(false);
  });

  it("returns an empty object for an absent schema", () => {
    expect(authorDefaults(undefined)).toEqual({});
  });

  it("returns an empty object for a schema with no properties", () => {
    expect(authorDefaults({ type: "object", properties: {} })).toEqual({});
  });

  it("does not read `default` from anything but a top-level property", () => {
    const nested: JSONSchemaObject = {
      type: "object",
      properties: {
        outer: { type: "object", properties: { inner: { type: "string", default: "deep" } } },
      },
    };
    expect(authorDefaults(nested)).toEqual({});
  });
});

describe("mapAfpsToRjsf", () => {
  it("preserves schema contents when no adapter-level tweaks apply", () => {
    const schema: JSONSchemaObject = {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    };
    const { schema: out } = mapAfpsToRjsf({ schema });
    expect(out).toEqual(schema);
  });

  it("marks const properties as read-only", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          platform: { type: "string", const: "appstrate" },
          name: { type: "string" },
        },
      },
    };
    const { uiSchema } = mapAfpsToRjsf(wrapper);
    expect(uiSchema.platform).toMatchObject({ "ui:readonly": true });
    expect(uiSchema.name).toBeUndefined();
  });

  it("maps array-of-enum to multiselect and injects uniqueItems", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          channels: {
            type: "array",
            items: { type: "string", enum: ["email", "sms", "slack"] },
          },
        },
      },
    };
    const { schema, uiSchema } = mapAfpsToRjsf(wrapper);
    expect(uiSchema.channels).toMatchObject({ "ui:widget": "multiselect" });
    expect(schema.properties.channels?.uniqueItems).toBe(true);
  });

  it("preserves existing uniqueItems on array-of-enum", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          tags: {
            type: "array",
            uniqueItems: false,
            items: { type: "string", enum: ["a", "b"] },
          },
        },
      },
    };
    const { schema } = mapAfpsToRjsf(wrapper);
    // Falsy uniqueItems still triggers injection (the manifest author almost
    // certainly wants the multi-select UX).
    expect(schema.properties.tags?.uniqueItems).toBe(true);
  });

  it("does not mutate the input schema", () => {
    const schema: JSONSchemaObject = {
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: { type: "string", enum: ["a", "b"] },
        },
      },
    };
    mapAfpsToRjsf({ schema });
    expect(schema.properties.tags?.uniqueItems).toBeUndefined();
  });

  it("maps file fields to ui:widget=file with options", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          doc: { type: "string", format: "uri", contentMediaType: "application/pdf" },
          photos: {
            type: "array",
            items: { type: "string", format: "uri", contentMediaType: "image/*" },
            maxItems: 3,
          },
        },
      },
      file_constraints: {
        doc: { accept: ".pdf", max_size: 1_000_000 },
        photos: { accept: "image/*" },
      },
    };
    const { uiSchema } = mapAfpsToRjsf(wrapper);
    expect(uiSchema.doc).toMatchObject({
      "ui:widget": "file",
      // RJSF widget option name (`maxSize`) is camelCase — widget API,
      // not AFPS manifest field.
      "ui:options": { accept: ".pdf", maxSize: 1_000_000 },
    });
    expect(uiSchema.photos).toMatchObject({
      "ui:widget": "file",
      "ui:options": { multiple: true, accept: "image/*", maxFiles: 3 },
    });
  });

  const file = (contentMediaType: string): JSONSchema7 => ({
    type: "string",
    format: "uri",
    contentMediaType,
  });
  it.each<[string, JSONSchema7, string | undefined, string | undefined]>([
    ["its media type and extension", file("application/pdf"), undefined, "application/pdf,.pdf"],
    ["those of a list's items", { type: "array", items: file("text/csv") }, "", "text/csv,.csv"],
    // Windows names it `application/x-zip-compressed`.
    ["an archive", file("application/zip"), undefined, "application/zip,.zip"],
    ["a type of no known extension", file("audio/mpeg"), undefined, "audio/mpeg"],
    ["a family of types", file("image/*"), undefined, "image/*"],
    ["a type less its parameters", file("Text/CSV; charset=utf-8"), undefined, "text/csv,.csv"],
    ["the author's `accept` alone", file("application/pdf"), ".docx", ".docx"],
    ["anything, for the type of any file", file("application/octet-stream"), undefined, undefined],
    ["anything, when it names no type", file(""), undefined, undefined],
  ])("a file field accepts %s", (_, prop, accept, expected) => {
    expect(fileFieldLimits(prop, { accept }).accept).toBe(expected);
  });

  it("maps property_order to ui:order with wildcard", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
      },
      property_order: ["c", "a"],
    };
    const { uiSchema } = mapAfpsToRjsf(wrapper);
    expect(uiSchema["ui:order"]).toEqual(["c", "a", "b", "*"]);
  });

  it("writes the message field on several lines, and no other string", () => {
    const { uiSchema } = mapAfpsToRjsf({
      schema: {
        type: "object",
        properties: { request: { type: "string" }, subject: { type: "string" } },
      },
      ui_hints: { request: { placeholder: "Ask…" } },
      message_field: "request",
    });
    expect(uiSchema.request).toEqual({ "ui:widget": "textarea", "ui:placeholder": "Ask…" });
    expect(uiSchema.subject).toBeUndefined();
  });

  it("leaves a message field its own input when it is no plain string", () => {
    const fields: JSONSchema7[] = [
      { type: "number" },
      { type: "string", format: "date" },
      { type: "string", enum: ["a", "b"] },
      { type: "string", oneOf: [{ const: "a", title: "A" }] },
      { type: "string", format: "uri", contentMediaType: "application/pdf" },
    ];
    for (const request of fields) {
      const { uiSchema } = mapAfpsToRjsf({
        schema: { type: "object", properties: { request } },
        message_field: "request",
      });
      expect(uiSchema.request ?? {}).not.toMatchObject({ "ui:widget": "textarea" });
    }
  });

  it("maps long maxLength strings to textarea", () => {
    const wrapper: SchemaWrapper = {
      schema: {
        type: "object",
        properties: {
          bio: { type: "string", maxLength: 2000 },
          title: { type: "string", maxLength: 200 },
        },
      },
      ui_hints: { bio: { placeholder: "Tell us…" } },
    };
    const { uiSchema } = mapAfpsToRjsf(wrapper);
    expect(uiSchema.bio).toMatchObject({ "ui:widget": "textarea", "ui:placeholder": "Tell us…" });
    expect(uiSchema.title).toBeUndefined();
  });
});

describe("asJSONSchemaObject", () => {
  it("is an unchecked cast — returns its argument", () => {
    const raw: unknown = { type: "object", properties: {} };
    expect(asJSONSchemaObject(raw)).toEqual(raw as JSONSchemaObject);
  });
});

const file = (name: string, type: string) => ({ name, type });

describe("fileMatchesAccept", () => {
  describe('"*/*" wildcard', () => {
    it("accepts any file regardless of MIME or extension (regression — BUGS-EVO §1.1)", () => {
      expect(fileMatchesAccept(file("doc.pdf", "application/pdf"), "*/*")).toBe(true);
      expect(fileMatchesAccept(file("img.png", "image/png"), "*/*")).toBe(true);
      expect(fileMatchesAccept(file("noext", ""), "*/*")).toBe(true);
      expect(fileMatchesAccept(file("blob", "application/octet-stream"), "*/*")).toBe(true);
    });

    it("accepts files even when MIME is empty (browser sometimes omits)", () => {
      expect(fileMatchesAccept(file("weird.xyz", ""), "*/*")).toBe(true);
    });
  });

  describe("extension match (.ext)", () => {
    it("accepts a file whose extension matches", () => {
      expect(fileMatchesAccept(file("report.pdf", "application/pdf"), ".pdf")).toBe(true);
    });

    it("is case-insensitive on both extension and accept token", () => {
      expect(fileMatchesAccept(file("REPORT.PDF", "application/pdf"), ".pdf")).toBe(true);
      expect(fileMatchesAccept(file("report.pdf", "application/pdf"), ".PDF")).toBe(true);
    });

    it("rejects a file whose extension differs", () => {
      expect(fileMatchesAccept(file("report.docx", "application/vnd…"), ".pdf")).toBe(false);
    });

    it("rejects a file with no extension", () => {
      expect(fileMatchesAccept(file("noext", "application/pdf"), ".pdf")).toBe(false);
    });
  });

  describe("MIME family (type/*)", () => {
    it("accepts any MIME in the family", () => {
      expect(fileMatchesAccept(file("a.png", "image/png"), "image/*")).toBe(true);
      expect(fileMatchesAccept(file("a.jpg", "image/jpeg"), "image/*")).toBe(true);
    });

    it("rejects MIME from a different family", () => {
      expect(fileMatchesAccept(file("a.pdf", "application/pdf"), "image/*")).toBe(false);
    });
  });

  describe("exact MIME (type/subtype)", () => {
    it("accepts an exact MIME match", () => {
      expect(fileMatchesAccept(file("a.pdf", "application/pdf"), "application/pdf")).toBe(true);
    });

    it("rejects a different subtype", () => {
      expect(fileMatchesAccept(file("a.json", "application/json"), "application/pdf")).toBe(false);
    });
  });

  describe("comma-separated lists", () => {
    it("accepts when any entry matches (mixed extensions + MIMEs)", () => {
      expect(fileMatchesAccept(file("a.pdf", "application/pdf"), ".docx, application/pdf")).toBe(
        true,
      );
      expect(fileMatchesAccept(file("a.png", "image/png"), ".pdf, image/*")).toBe(true);
    });

    it('accepts everything when "*/*" is anywhere in the list', () => {
      expect(fileMatchesAccept(file("a.exe", "application/x-msdownload"), ".pdf, */*")).toBe(true);
    });

    it("rejects when no entry matches", () => {
      expect(fileMatchesAccept(file("a.exe", "application/x-msdownload"), ".pdf, image/*")).toBe(
        false,
      );
    });

    it("ignores empty entries from extra commas / whitespace", () => {
      expect(fileMatchesAccept(file("a.pdf", "application/pdf"), " , .pdf , ")).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("accepts everything when accept is empty / whitespace only", () => {
      expect(fileMatchesAccept(file("a.exe", "application/x-msdownload"), "")).toBe(true);
      expect(fileMatchesAccept(file("a.exe", "application/x-msdownload"), "   ")).toBe(true);
      expect(fileMatchesAccept(file("a.exe", "application/x-msdownload"), ",,")).toBe(true);
    });
  });
});

describe("fileRefusal", () => {
  const pdf = { name: "a.pdf", type: "application/pdf", size: 100 };

  it("says which limit a file breaks, the type first", () => {
    expect(fileRefusal(pdf, { accept: ".docx", maxSize: 10 })).toBe("type");
    expect(fileRefusal(pdf, { accept: ".pdf", maxSize: 99 })).toBe("size");
  });

  it("takes a file at the size limit, and any file when nothing is declared", () => {
    expect(fileRefusal(pdf, { accept: ".pdf", maxSize: 100 })).toBeUndefined();
    expect(fileRefusal(pdf, {})).toBeUndefined();
  });
});
