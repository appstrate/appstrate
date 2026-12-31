// SPDX-License-Identifier: Apache-2.0

/**
 * The stored input values of an agent and its locks (`input_settings`): what a settings door may
 * write, and whether a launch can be valid over them. A launch resolves through them in
 * `request-resolution.ts`.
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
 * Stored input values as a settings door writes them, at either level: the WHOLE
 * document (at the organization's, the result of the field-level merge of `PATCH …/settings`), pruned to the properties `schema` declares, then validated as a partial layer.
 *
 * Pruning, not refusing: the editor form only renders declared properties, so a key naming none is
 * invisible and un-removable there, and the launch form would seed it as caller input on every
 * run. This is not the silent drop of a caller value `assertFieldsUnlocked` refuses: the editor
 * replaces the whole document, and a key matching no property has nothing to resolve into.
 * Pruning BEFORE validation also keeps an `additionalProperties: false` schema saveable.
 *
 * Validated with `required` dropped: a required field left empty is legitimately asked at launch,
 * while a wrong-typed value is refused here rather than at every run.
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
 * Write-time guard: a required field may not be locked with no value behind it.
 *
 * Locking a field removes it from the launch form, so a required field locked
 * with neither an author `default` nor an editor value is unsatisfiable AND
 * invisible — every run of the agent would fail schema validation and no user
 * could see why. Refuse the configuration instead of shipping the dead end.
 *
 * A file field needs a file behind it, as a launch does; the schema of any other says whether `""` or
 * `null` is a value. The whole document is judged, so a lock stored before is refused with the rest.
 *
 * Throws `ApiError(400, "locked_required_field_empty")`.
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
