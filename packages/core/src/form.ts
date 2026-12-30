// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

// ---------------------------------------------------------------------------
// @appstrate/core/form — AFPS schema wrapper + RJSF adapter
// ---------------------------------------------------------------------------
// AFPS agent manifests carry a wrapper around a pure JSON Schema 2020-12
// document plus three pieces of UI metadata (file constraints, UI hints,
// property order); the platform adds a fourth, the message field. This
// module owns the wrapper types, a handful of narrow detection helpers,
// the author-default reader every input resolver builds on, and the
// single transformation that bridges the AFPS wrapper to a React JSON
// Schema Form `<Form>` input shape (`schema` + `uiSchema`).
//
// Client-side form rendering is fully delegated to RJSF — this file no
// longer contains field descriptors, form value initializers, or
// hand-rolled validators.
// ---------------------------------------------------------------------------

// ─── JSON Schema Types (from @types/json-schema, draft-07 — compatible with 2020-12) ─

import { isFileField, isMultipleFileField } from "@appstrate/afps-shared/file-field";
import type { JSONSchema7, JSONSchema7Type, JSONSchema7TypeName } from "json-schema";
import { normalizeMime } from "./mime.ts";
import { extensionForMime } from "./naming.ts";
export type { JSONSchema7, JSONSchema7Type, JSONSchema7TypeName };

/** A JSON Schema object with typed properties — the root of input/output schemas. */
export interface JSONSchemaObject {
  type: "object";
  properties: Record<string, JSONSchema7>;
  required?: string[];
}

/**
 * Cast a loosely-typed schema (e.g. from DB / Zod parse) to JSONSchemaObject.
 * Use at system boundaries where the data is known to be a valid JSON Schema
 * object but TypeScript cannot verify it (JSONB columns, dynamic manifests).
 */
export function asJSONSchemaObject(schema: unknown): JSONSchemaObject {
  return schema as JSONSchemaObject;
}

// ─── AFPS Schema Wrapper Types ───────────────────────────────────────────────

/** Constraints for file upload fields defined in AFPS schemas. */
export interface FileConstraint {
  /** Accepted MIME types or file extensions (e.g. "image/*", ".pdf"). */
  accept?: string;
  /** Maximum file size in bytes. */
  max_size?: number;
}

/** UI rendering hints for form fields. */
export interface UIHint {
  /** Placeholder text to display in the input field. */
  placeholder?: string;
}

/** A JSON Schema object with its form metadata: AFPS's (file constraints, UI hints, ordering) and the platform's. */
export interface SchemaWrapper {
  /** The JSON Schema object defining the form structure. */
  schema: JSONSchemaObject;
  /** Per-field file upload constraints, keyed by property name. */
  file_constraints?: Record<string, FileConstraint>;
  /** Per-field UI rendering hints, keyed by property name. */
  ui_hints?: Record<string, UIHint>;
  /** Ordered list of property names controlling form field display order. */
  property_order?: string[];
  /** The platform's own: the property that holds what a person says to the agent. */
  message_field?: string;
}

// ─── File Field Detection ────────────────────────────────────────────────────

export { isFileField, isMultipleFileField };

/** Whether a credential field is a secret: the rule a form masks by and a label reads. */
export function isSecretField(prop: JSONSchema7): boolean {
  return prop.writeOnly === true || prop.format === "password";
}

/** Whether a schema has any file fields (format: "uri" + contentMediaType). */
export function schemaHasFileFields(schema?: JSONSchemaObject): boolean {
  if (!schema?.properties) return false;
  return Object.values(schema.properties).some(isFileField);
}

/** What a file field takes, under the option names of the form's file widget. */
export interface FileFieldLimits {
  /** Whether the field takes a list of files; one otherwise. */
  multiple?: true;
  /** Accepted MIME types and file extensions, as an HTML `accept` attribute. */
  accept?: string;
  /** Maximum size of each file, in bytes. */
  maxSize?: number;
  /** Maximum number of files of a list. */
  maxFiles?: number;
}

/**
 * What the media type a file node declares accepts: nothing said when it takes any file. Its
 * extension comes too, since a browser gives some files no type, or another one.
 */
function mediaTypeAccept(node: unknown): string | undefined {
  const { contentMediaType } = node as { contentMediaType?: unknown };
  const type = typeof contentMediaType === "string" ? normalizeMime(contentMediaType) : "";
  // AFPS §5.2: how a field that takes any file type is declared.
  if (!type || type === "application/octet-stream") return undefined;
  const extension = extensionForMime(type);
  return extension ? `${type},.${extension}` : type;
}

/** The limits a file field declares: its `file_constraints`, and its schema's. */
export function fileFieldLimits(prop: JSONSchema7, constraint?: FileConstraint): FileFieldLimits {
  const multiple = isMultipleFileField(prop);
  const accept = constraint?.accept || mediaTypeAccept(multiple ? [prop.items].flat()[0] : prop);
  return {
    ...(multiple ? { multiple } : {}),
    ...(accept ? { accept } : {}),
    ...(constraint?.max_size != null ? { maxSize: constraint.max_size } : {}), // canonical-casing-exempt: the file widget's own option name, never written to a manifest
    ...(prop.maxItems != null ? { maxFiles: prop.maxItems } : {}),
  };
}

/**
 * Tests whether a file matches an HTML `accept` attribute. Mirrors the
 * MDN-documented matching rules:
 *   - `*\/*`               → any file (HTML standard accept-any wildcard)
 *   - `.ext`              → extension match (case-insensitive)
 *   - `type/*`             → MIME family match (e.g. `image/*`)
 *   - `type/subtype`       → exact MIME match
 *
 * `accept` may be a comma-separated list; the file matches if **any** entry
 * matches. Empty / whitespace-only entries are ignored.
 */
export function fileMatchesAccept(file: { name: string; type: string }, accept: string): boolean {
  const allowed = accept
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  const ext = file.name.includes(".") ? `.${file.name.split(".").pop()!.toLowerCase()}` : "";
  const type = file.type.toLowerCase();
  return allowed.some((a) => {
    if (a === "*/*") return true;
    if (a.startsWith(".")) return a === ext;
    if (a.endsWith("/*")) return type.startsWith(a.slice(0, -1));
    return type === a;
  });
}

/** Why a field with these limits does not take a file, by itself: `undefined` when it does. */
export function fileRefusal(
  file: { name: string; type: string; size: number },
  { accept, maxSize }: Pick<FileFieldLimits, "accept" | "maxSize">,
): "type" | "size" | undefined {
  if (accept && !fileMatchesAccept(file, accept)) return "type";
  if (maxSize && file.size > maxSize) return "size";
  return undefined;
}

// ─── Ordered Keys ────────────────────────────────────────────────────────────

/** Return schema property keys respecting property_order, with unlisted keys appended. */
export function getOrderedKeys(schema: JSONSchemaObject, property_order?: string[]): string[] {
  const allKeys = Object.keys(schema.properties ?? {});
  if (!property_order?.length) return allKeys;
  const ordered = property_order.filter((k) => k in schema.properties);
  const rest = allKeys.filter((k) => !property_order.includes(k));
  return rest.length ? [...ordered, ...rest] : ordered;
}

// ─── Author defaults ─────────────────────────────────────────────────────────

/**
 * Top-level properties of a JSON Schema that declare a `default` keyword,
 * as a plain value map. Properties without a `default` are absent (NOT set to
 * `null`) — an absent property must stay absent so a lower layer, or the
 * schema's own `required` check, sees the truth.
 *
 * This is the author layer of input resolution, and it lives here so the
 * platform and the CLI compute it identically: the same bundle must yield the
 * same parameters whether the run is launched locally or on a platform.
 */
export function authorDefaults(schema: JSONSchemaObject | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    if (prop && typeof prop === "object" && prop.default !== undefined) {
      out[key] = prop.default;
    }
  }
  return out;
}

// ─── AFPS → RJSF adapter ─────────────────────────────────────────────────────

/**
 * Structural shape of the uiSchema consumed by RJSF. We do not depend on
 * `@rjsf/utils` to keep `@appstrate/core` server-friendly. Widget identifiers
 * and options are documented by RJSF — these two keys are enough for the
 * adapter.
 */
export interface RjsfUiSchema {
  /** Order in which top-level properties appear (`"*"` is the wildcard). */
  "ui:order"?: string[];
  [key: string]: string | string[] | number | boolean | RjsfUiSchemaField | undefined;
}

/** Per-property entry inside a uiSchema. */
export interface RjsfUiSchemaField {
  "ui:widget"?: string;
  "ui:placeholder"?: string;
  "ui:help"?: string;
  "ui:options"?: Record<string, unknown>;
  "ui:order"?: string[];
  [key: string]: unknown;
}

/** A string whose schema asks for no input of its own (a date, an email, a list of choices). */
function isPlainString(prop: JSONSchema7): boolean {
  return (
    prop.type === "string" &&
    !["format", "enum", "const", "oneOf", "anyOf"].some((keyword) => keyword in prop)
  );
}

/**
 * Map an AFPS `SchemaWrapper` to the two inputs RJSF needs:
 *   - `schema`: pure JSON Schema 2020-12 (passed through as-is).
 *   - `uiSchema`: derived from `file_constraints`, `ui_hints`, `property_order`,
 *     `message_field` (a plain string is written on several lines) and
 *     file-field detection.
 *
 * File fields are marked `ui:widget = "file"`. The widget implementation on
 * the frontend is responsible for uploading the binary via `POST /api/uploads`
 * and writing back a `"upload://upl_xxx"` URI into the form data — this
 * module does not know about the upload protocol.
 */
export function mapAfpsToRjsf(rawWrapper: SchemaWrapper): {
  schema: JSONSchemaObject;
  uiSchema: RjsfUiSchema;
} {
  const wrapper = rawWrapper;
  const fileConstraints = wrapper.file_constraints;
  const uiHints = wrapper.ui_hints;
  const propertyOrder = wrapper.property_order;

  const rawSchema = wrapper.schema;
  const uiSchema: RjsfUiSchema = {};
  const properties: Record<string, JSONSchema7> = { ...(rawSchema?.properties ?? {}) };
  const schema: JSONSchemaObject = { ...rawSchema, properties };

  if (propertyOrder?.length && schema?.properties) {
    const order = propertyOrder.filter((k) => k in schema.properties);
    const rest = Object.keys(schema.properties).filter((k) => !propertyOrder.includes(k));
    const full = [...order, ...rest, "*"];
    // RJSF requires "*" to cover unlisted fields; include it defensively.
    uiSchema["ui:order"] = full;
  }

  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    const field: RjsfUiSchemaField = {};
    const hint = uiHints?.[key];
    // `type` may be a union and `items` a tuple: the first entry decides.
    const items = [prop.items].flat()[0];
    const isArrayOfEnum =
      [prop.type].flat()[0] === "array" &&
      typeof items === "object" &&
      Array.isArray(items?.enum) &&
      items.enum.length > 0;
    const isConst = "const" in prop;

    if (hint?.placeholder) {
      field["ui:placeholder"] = hint.placeholder;
    }

    if (isConst) {
      field["ui:readonly"] = true;
    }

    if (isFileField(prop)) {
      field["ui:widget"] = "file";
      const limits = fileFieldLimits(prop, fileConstraints?.[key]);
      if (Object.keys(limits).length > 0) field["ui:options"] = { ...limits };
    } else if (isArrayOfEnum) {
      // RJSF's ArrayField renders array-of-enum as repeatable rows (add/remove)
      // unless `uniqueItems: true` is set — in which case it picks the multi-
      // select path. Manifest authors writing `items.enum` almost always mean
      // "pick N distinct values from this set", so we inject the flag here to
      // spare them the footgun. Safe because backend validation runs against
      // the original manifest schema, not this UI-adapted copy.
      if (!prop.uniqueItems) {
        properties[key] = { ...prop, uniqueItems: true };
      }
      field["ui:widget"] = "multiselect";
    } else if (
      (typeof prop.maxLength === "number" && prop.maxLength > 500) ||
      (key === wrapper.message_field && isPlainString(prop))
    ) {
      field["ui:widget"] = "textarea";
    }

    if (Object.keys(field).length > 0) {
      uiSchema[key] = field;
    }
  }

  return { schema, uiSchema };
}
