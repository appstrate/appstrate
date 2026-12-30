// SPDX-License-Identifier: Apache-2.0

/**
 * Client view of input resolution. The server resolves
 * `schema.default` → stored value (per field, the space's else the organization's) → schedule
 * value → caller input, and refuses a locked field (400 `locked_input_field`). Launch surfaces read
 * the agent's input through {@link launchInput}, then derive their display states from `values` +
 * `locked_fields` via `partitionInputFields` (`@appstrate/core/input-resolution`).
 */

import { jsonText } from "@appstrate/afps-shared/json-text";
import {
  getOrderedKeys,
  isFileField,
  isMultipleFileField,
  type JSONSchemaObject,
  type SchemaWrapper,
} from "@appstrate/core/form";
import {
  missingRequiredFields,
  resolvedInputDefaults,
  withoutLockedFields,
  type AgentInputSettings,
  type AgentLaunchInput,
} from "@appstrate/core/input-resolution";

/** Narrows a wrapper to `keys` with its per-field metadata; a `required` naming an absent property would make the subset unsatisfiable, so it is dropped. `null` when empty. */
export function subsetWrapper(
  wrapper: SchemaWrapper | undefined,
  keys: string[],
): SchemaWrapper | null {
  if (!wrapper?.schema?.properties || keys.length === 0) return null;
  const kept = new Set(keys);
  const properties = Object.fromEntries(
    Object.entries(wrapper.schema.properties).filter(([key]) => kept.has(key)),
  );
  if (Object.keys(properties).length === 0) return null;
  const required = (wrapper.schema.required ?? []).filter((key) => key in properties);
  // Carry only the definition containers a kept property may `$ref` (RJSF
  // throws without them). Other root keywords (`allOf`, `dependentRequired`,
  // `minProperties`, …) can name dropped keys and make the subset unsatisfiable.
  const definitions = Object.fromEntries(
    Object.entries(wrapper.schema).filter(([key]) => key === "$defs" || key === "definitions"),
  );
  const schema: JSONSchemaObject = {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    ...definitions,
  };
  const fileConstraints = pickKeys(wrapper.file_constraints, kept);
  const uiHints = pickKeys(wrapper.ui_hints, kept);
  const order = (wrapper.property_order ?? []).filter((key) => key in properties);
  const messageField = wrapper.message_field;
  return {
    schema,
    ...(fileConstraints ? { file_constraints: fileConstraints } : {}),
    ...(uiHints ? { ui_hints: uiHints } : {}),
    ...(order.length > 0 ? { property_order: order } : {}),
    ...(messageField && messageField in properties ? { message_field: messageField } : {}),
  };
}

function pickKeys<T>(
  map: Record<string, T> | undefined,
  keep: Set<string>,
): Record<string, T> | undefined {
  if (!map) return undefined;
  const out = Object.fromEntries(Object.entries(map).filter(([key]) => keep.has(key)));
  return Object.keys(out).length > 0 ? out : undefined;
}

type SpaceAgentInput = AgentInputSettings & { in_force: { values: Record<string, unknown> } };

const launchInputs = new WeakMap<SpaceAgentInput, SpaceAgentInput>();

/**
 * An agent's input as a launch in the space reads it: the values in force (`in_force`, the server's
 * merge of the organization's and the space's). The same object for the same detail, so a form's memoized partition holds.
 */
export function launchInput<T extends SpaceAgentInput>(input: T): T {
  const cached = launchInputs.get(input);
  if (cached) return cached as T;
  const merged = { ...input, values: input.in_force.values };
  launchInputs.set(input, merged);
  return merged;
}

export function hasInputFields(wrapper: SchemaWrapper | undefined): boolean {
  return !!wrapper?.schema?.properties && Object.keys(wrapper.schema.properties).length > 0;
}

/** Seed for a launch form: author `default` overlaid by the stored value, then `seed` (a re-run's input or a schedule's frozen values). Locked keys are dropped (the run route refuses them). */
export function initialInputValues(
  wrapper: SchemaWrapper | undefined,
  settings: AgentInputSettings,
  seed?: Record<string, unknown>,
): Record<string, unknown> {
  return withoutLockedFields(
    { ...resolvedInputDefaults(wrapper, settings), ...(seed ?? {}) },
    settings.locked_fields,
  );
}

/**
 * Seed for a form whose SCHEMA can change under it (the run-with-options version selector). Stored
 * `values` are version-independent but an author `default` belongs to the launched version;
 * seeding it would freeze the version selected at open time, so the wrapper supplies defaults itself.
 */
export function storedInputValues(settings: AgentInputSettings): Record<string, unknown> {
  return withoutLockedFields(settings.values, settings.locked_fields);
}

/** An input field's name for a person. */
export function fieldTitle(wrapper: SchemaWrapper | undefined, key: string): string {
  return wrapper?.schema?.properties?.[key]?.title || key;
}

/** The input an agent's detail serves, as {@link launchInput} reads it. */
export type MessageInput = AgentLaunchInput & AgentInputSettings;

/** What a message to an agent holds, as the agent's `input` declares it, each list in presentation order. */
export interface MessageFields {
  input: MessageInput;
  /** Its text's. */
  text: string;
  files: string[];
  /** Those of `files` that must hold one. */
  requiredFiles: string[];
  /** Asked at each message: required, and given by no level. */
  asked: string[];
  /** The others, which have a value or can go without. */
  settings: string[];
  /**
   * What draws `asked` and `settings`: a field whose value the reader is not shown has one, so it is
   * not required there.
   */
  form: MessageInput;
}

/**
 * The fields of a message whose text goes to `text`. No file is required: the agent still has those
 * of the messages before it.
 */
export function messageFields(input: MessageInput, text: string): MessageFields {
  const keys = getOrderedKeys(input.schema, input.property_order);
  const open = keys.filter((key) => !input.locked_fields.includes(key));
  const files = open.filter((key) => isFileField(input.schema.properties[key]));
  const missing = missingRequiredFields(input).open;
  const empty = Object.fromEntries(keys.map((key) => [key, undefined]));
  const form = {
    ...input,
    schema: { ...input.schema, required: missingRequiredFields(input, empty).open },
  };
  const others = open.filter((key) => key !== text && !files.includes(key));
  return {
    input,
    text,
    form,
    files,
    requiredFiles: [],
    asked: others.filter((key) => missing.includes(key)),
    settings: others.filter((key) => !missing.includes(key)),
  };
}

/** {@link messageFields} of a first message, which no other gave its required files before. */
export function firstMessageFields(input: MessageInput, text: string): MessageFields {
  const fields = messageFields(input, text);
  const given = resolvedInputDefaults(input, {
    values: input.in_force.values,
    locked_fields: input.locked_fields,
  });
  const requiredFiles = fields.files.filter(
    (key) =>
      input.schema.required?.includes(key) &&
      !(key in input.in_force.sources) &&
      [given[key] ?? ""].flat().every((uri) => uri === ""),
  );
  return { ...fields, requiredFiles };
}

/**
 * What was prepared of a message that the agent's input still takes, `fields` (all of it while they
 * are not known): the agent may have changed since. A file for no field is not, nor an emptied setting.
 */
export function takenByInput<F extends { field: string | null }>(
  fields: Pick<MessageFields, "files" | "asked" | "settings"> | undefined,
  { files, settings }: { files: readonly F[]; settings: Record<string, unknown> },
): { files: readonly (F & { field: string })[]; settings: Record<string, unknown> } {
  const open = fields && [...fields.asked, ...fields.settings];
  const goes = (file: F): file is F & { field: string } =>
    file.field !== null && (!fields || fields.files.includes(file.field));
  return {
    files: files.filter(goes),
    settings: Object.fromEntries(
      Object.entries(settings).filter(
        ([key, value]) => value !== undefined && (!open || open.includes(key)),
      ),
    ),
  };
}

/** What a message holds: `filled` is what the forms fill in by themselves, `settings` what the person set. */
interface MessageContent {
  message: string;
  files: readonly { field: string; uri?: string | undefined }[];
  filled: Record<string, unknown>;
  settings: Record<string, unknown>;
}

/**
 * The launch input of a message whose text goes to the field `text`: the fields `asked` with what
 * fills them, the settings that differ from their value, the files that are up, and the text if any.
 */
export function messageValues(
  input: MessageInput,
  { text, asked }: Pick<MessageFields, "text" | "asked">,
  { message, files, filled, settings }: MessageContent,
): Record<string, unknown> {
  const values: Record<string, unknown> = {
    ...Object.fromEntries(asked.map((key) => [key, filled[key]])),
    ...changedInputValues(input, input, settings),
  };
  for (const { field, uri } of files) {
    if (!uri) continue;
    const property = input.schema.properties[field];
    values[field] =
      property && isMultipleFileField(property)
        ? [...((values[field] as string[] | undefined) ?? []), uri]
        : uri;
  }
  const said = message.trim();
  if (said) values[text] = said;
  return values;
}

/** Compact rendering of a resolved value for read-only display; `undefined` = no layer supplies one. */
export function formatInputValue(value: unknown): string {
  if (value === undefined) return "—";
  return jsonText(value);
}

/** An input field's key as a label. */
export function humanizeInputKey(key: string): string {
  const label = key
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return label ? label.charAt(0).toLocaleUpperCase() + label.slice(1) : key;
}

/** Structural equality: values are arbitrary JSON, so `===` would freeze identical values onto the caller's layer. */
export function sameInputValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameInputValue(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => key in right && sameInputValue(left[key], right[key]));
}

/**
 * The organization's input values as a merge patch (RFC 7396, `PATCH …/settings`) from `saved` to
 * `draft`: a changed field carries its value, a removed one `null`, an unchanged one nothing.
 */
export function inputValuesPatch(
  saved: Record<string, unknown>,
  draft: Record<string, unknown>,
): Record<string, unknown> {
  const keys = new Set([...Object.keys(saved), ...Object.keys(draft)]);
  return Object.fromEntries(
    [...keys]
      .filter((key) => !sameInputValue(saved[key], draft[key]))
      .map((key) => [key, draft[key] === undefined ? null : draft[key]]),
  );
}

/**
 * A space's input settings draft with `key` locked (`on`) or unlocked. Locking a field the space
 * leaves to the organization pins the organization's value (`inherited`) here: a lock holds the
 * space's own value, which the organization's level can no longer pull away. Unlocking gives the
 * field back to the organization while the space saved no value of its own (`saved`) and the
 * pinned one is still the organization's.
 */
export function toggleInputLock(
  draft: AgentInputSettings,
  key: string,
  on: boolean,
  { saved, inherited }: { saved: Record<string, unknown>; inherited: Record<string, unknown> },
): AgentInputSettings {
  const values = { ...draft.values };
  if (on && values[key] === undefined && inherited[key] !== undefined) {
    values[key] = inherited[key];
  }
  if (
    !on &&
    saved[key] === undefined &&
    inherited[key] !== undefined &&
    sameInputValue(values[key], inherited[key])
  ) {
    delete values[key];
  }
  return {
    values,
    locked_fields: on
      ? [...draft.locked_fields, key]
      : draft.locked_fields.filter((field) => field !== key),
  };
}

/**
 * The values THIS layer actually decides. The form is seeded with each field's resolved value;
 * submitting it verbatim would claim all of them on a layer that outranks their source, freezing
 * them. Keeps only keys differing from layers 1+2, which still supply the CURRENT value at launch.
 */
export function changedInputValues(
  wrapper: SchemaWrapper | undefined,
  settings: AgentInputSettings,
  values: Record<string, unknown>,
): Record<string, unknown> {
  const resolved = resolvedInputDefaults(wrapper, settings);
  return withoutLockedFields(
    Object.fromEntries(
      Object.entries(values).filter(([key, value]) => !sameInputValue(value, resolved[key])),
    ),
    settings.locked_fields,
  );
}
