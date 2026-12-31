// SPDX-License-Identifier: Apache-2.0

/**
 * The stored input values of an agent and its locks (`input_settings`): what a settings door may
 * write, and whether a launch can be valid over them.
 */

import {
  asJSONSchemaObject,
  authorDefaults,
  isFileField,
  type JSONSchemaObject,
} from "@appstrate/core/form";
import { missingRequiredFields } from "@appstrate/core/input-resolution";
import { ApiError, validationFailed } from "../lib/errors.ts";
import { validateAgainstSchema, validateInput } from "./schema.ts";

/**
 * The whole document a settings door stores, at either level (the organization's once its patch is
 * merged): pruned to the properties `schema` declares, then validated as a partial layer.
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

/**
 * Refuses a required field locked with neither an author `default` nor an editor value: absent from
 * the launch form, it would fail every run of the agent, and no user could see why.
 *
 * A file field needs a file behind it, as a launch does. Any other passes on a stored `""` or `null`,
 * which a launch takes for no value. The whole document is judged, so a lock stored before is refused
 * with the rest.
 */
export function assertLockedFieldsSatisfiable(
  schema: JSONSchemaObject,
  lockedFields: string[],
  editorValues: Record<string, unknown>,
): void {
  const given = { ...authorDefaults(schema), ...editorValues };
  const { locked } = missingRequiredFields(
    { schema, locked_fields: lockedFields, in_force: { values: editorValues, sources: {} } },
    { continuesRun: false },
  );
  for (const field of locked) {
    if (!isFileField(schema.properties?.[field]) && given[field] !== undefined) continue;
    throw new ApiError({
      status: 400,
      code: "locked_required_field_empty",
      title: "Locked Required Field Has No Value",
      detail: `Field '${field}' is required and cannot be locked without a value — set a value for it, or unlock it so it is asked at launch.`,
      param: `locked_fields.${field}`,
    });
  }
}
