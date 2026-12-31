// SPDX-License-Identifier: Apache-2.0

/** What a settings door may store of an agent's input values and their locks (`input_settings`). */

import { asJSONSchemaObject, authorDefaults, type JSONSchemaObject } from "@appstrate/core/form";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { ApiError, validationFailed } from "../lib/errors.ts";
import { validateAgainstSchema, validateInput } from "./schema.ts";

/**
 * What a settings door stores: the whole document, once the organization's patch is merged.
 *
 * Pruned, not refused: the editor renders declared properties alone, so nobody could see or remove
 * another key there. Pruned first, so that an `additionalProperties: false` schema can be saved.
 * Validated without `required`: a field left empty is asked at launch, a wrong type refused here.
 */
export function storedInputValues(
  schema: JSONSchemaObject,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const declared = new Set(Object.keys(schema.properties ?? {}));
  const kept = Object.fromEntries(Object.entries(values).filter(([key]) => declared.has(key)));
  const validation = validateAgainstSchema(kept, { ...schema, required: [] });
  if (!validation.valid) {
    throw validationFailed(
      validation.errors.map((e) => ({
        field: e.field ? `values.${e.field}` : "values",
        code: "invalid_input",
        title: "Invalid Input",
        message: e.message,
      })),
    );
  }
  return kept;
}

/** What an object schema says of each property alone, and what a `$ref` there may name. */
const PROPERTY_KEYWORDS: ReadonlySet<string> = new Set([
  "$id",
  "$defs",
  "definitions",
  "type",
  "properties",
  "patternProperties",
  "additionalProperties",
]);

/**
 * Whether a launch can be valid over the stored `values`: each of those no caller can replace, on a
 * locked field or on none `schema` declares any more, still fits it. A rule on the input as a whole is
 * left to the launch, the caller having yet to give the rest.
 */
export function imposedInputFits(
  schema: JSONSchemaObject,
  lockedFields: readonly string[],
  values: Record<string, unknown>,
): boolean {
  const imposed = Object.entries({ ...authorDefaults(schema), ...values }).filter(
    ([field]) => lockedFields.includes(field) || !(field in (schema.properties ?? {})),
  );
  const alone = Object.entries(schema).filter(([keyword]) => PROPERTY_KEYWORDS.has(keyword));
  return (
    imposed.length === 0 ||
    validateInput(Object.fromEntries(imposed), asJSONSchemaObject(Object.fromEntries(alone))).valid
  );
}

/** Absent from the launch form, such a field would fail every run, and no user could see why. */
export function assertLockedFieldsSatisfiable(
  schema: JSONSchemaObject,
  lockedFields: string[],
  editorValues: Record<string, unknown>,
): void {
  const { locked } = missingRequiredFields(
    { schema, locked_fields: lockedFields, in_force: { values: editorValues, sources: {} } },
    { continuesRun: false },
  );
  const [field] = locked;
  if (field === undefined) return;
  throw new ApiError({
    status: 400,
    code: "locked_required_field_empty",
    title: "Locked Required Field Has No Value",
    detail: `Field '${field}' is required and cannot be locked without a value — set a value for it, or unlock it so it is asked at launch.`,
    param: `locked_fields.${field}`,
  });
}
