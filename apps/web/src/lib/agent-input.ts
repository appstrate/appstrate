// SPDX-License-Identifier: Apache-2.0

/**
 * Client view of input resolution. The server resolves
 * `schema.default` → stored value (per field, the space's else the organization's) → schedule
 * value → caller input, and refuses a locked field (400 `locked_input_field`). Launch surfaces read
 * the agent's input through {@link launchInput}, then derive their display states from `values` +
 * `locked_fields` via `partitionInputFields` (`@appstrate/core/input-resolution`).
 */

import { jsonText } from "@appstrate/afps-shared/json-text";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import {
  fileFieldLimits,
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
import type { AgentDetail } from "@appstrate/shared-types";
import type { FilePlace } from "@appstrate/ui/composer/files";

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
  return {
    schema,
    ...(fileConstraints ? { file_constraints: fileConstraints } : {}),
    ...(uiHints ? { ui_hints: uiHints } : {}),
    ...(order.length > 0 ? { property_order: order } : {}),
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

/** What a launch form shows: author `default` overlaid by the stored value, then `seed` (a re-run's input, a schedule's frozen values, what was set in the form). Locked keys are dropped (the run route refuses them). */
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
 * What a launch form shows, less the values `set` for a field its version of the agent lacks. A
 * schedule keeps those: its form may not read the version it fires.
 */
export const launchInputValues = (
  input: MessageInput,
  set: Record<string, unknown>,
): Record<string, unknown> =>
  initialInputValues(input, input, pickKeys(set, new Set(Object.keys(input.schema.properties))));

/** `set` less its emptied fields, which take back the value behind them: it is what a launch would use. */
export const withoutEmptied = (set: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(set).filter(([, value]) => value !== undefined));

/** An input field's name for a person. */
export function fieldTitle(wrapper: SchemaWrapper | undefined, key: string): string {
  return wrapper?.schema?.properties?.[key]?.title || key;
}

/** The input an agent's detail serves, as {@link launchInput} reads it. */
export type MessageInput = AgentLaunchInput & AgentInputSettings;

/** The parameters that go with a message to an agent, each list in presentation order. */
export interface MessageParameters {
  input: MessageInput;
  files: string[];
  /** Asked at each message: required, and given by no level. */
  asked: string[];
  /** The others, which have a value or can go without. */
  settings: string[];
  /** What draws `asked` and `settings`. */
  form: MessageInput;
}

/**
 * The input a form draws, whose `required` are the fields a launch that sends none is refused for:
 * neither one whose value the reader is not shown, nor a file when the launch continues a run.
 */
function formInput(input: MessageInput, continuesRun: boolean): MessageInput {
  const values = Object.fromEntries(
    Object.keys(input.schema.properties).map((key) => [key, undefined]),
  );
  const { open } = missingRequiredFields(input, { continuesRun, values });
  return { ...input, schema: { ...input.schema, required: open } };
}

export function messageParameters(input: MessageInput, continuesRun: boolean): MessageParameters {
  const keys = getOrderedKeys(input.schema, input.property_order);
  const open = keys.filter((key) => !input.locked_fields.includes(key));
  const files = open.filter((key) => isFileField(input.schema.properties[key]));
  const others = open.filter((key) => !files.includes(key));
  const missing = missingRequiredFields(input, { continuesRun }).open;
  return {
    input,
    form: formInput(input, continuesRun),
    files,
    asked: others.filter((key) => missing.includes(key)),
    settings: others.filter((key) => !missing.includes(key)),
  };
}

export interface MessageTakes {
  /** `null`: the agent takes no message, which the launch says. */
  message: AgentMessageDeclaration | null;
  /** `null`: it answers a question, and an answer takes none. */
  parameters: MessageParameters | null;
}

/** What a launch of the agent takes, as its detail says. */
export const launchTakes = (
  { message, input }: Pick<AgentDetail, "message" | "input">,
  continuesRun: boolean,
) => ({ message, parameters: messageParameters(launchInput(input), continuesRun) });

/** `values` stand over the settings', as those of a run launched again do. */
export function filePlaces(takes: MessageTakes, values?: Record<string, unknown>): FilePlace[] {
  const { message, parameters } = takes;
  const places: FilePlace[] = message?.attachments
    ? [{ id: null, limits: { multiple: true } }]
    : [];
  if (!parameters) return places;
  const { input, files, form } = parameters;
  const { open: notGiven } = missingRequiredFields(
    { ...input, schema: { ...input.schema, required: files } },
    { continuesRun: false, values },
  );
  return [
    ...places,
    ...files.map((id) => {
      const field = input.schema.properties[id]!;
      return {
        id,
        label: fieldTitle(input, id),
        description: field.description,
        limits: fileFieldLimits(field, input.file_constraints?.[id]),
        required: notGiven.includes(id) && form.schema.required!.includes(id),
        inSettings: !notGiven.includes(id),
      };
    }),
  ];
}

/** The addresses each of the `fields` holds, as the input has them: one, or the list of a field of several. */
export const fileValues = (
  { schema }: SchemaWrapper,
  fields: Readonly<Record<string, string[]>>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(fields).map(([key, uris]) => [
      key,
      isMultipleFileField(schema.properties[key]!) ? uris : uris[0],
    ]),
  );

/**
 * Those of the `settings` prepared that still go with a message, all while `takes` is not known: the
 * agent may have changed since, or asked a question. An emptied one does not.
 */
export function takenSettings(
  takes: MessageTakes | undefined,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const open = takes && [...(takes.parameters?.asked ?? []), ...(takes.parameters?.settings ?? [])];
  return Object.fromEntries(
    Object.entries(settings).filter(
      ([key, value]) => value !== undefined && (!open || open.includes(key)),
    ),
  );
}

/**
 * The launch input that goes with a message, less its files: the fields `asked` with what fills them,
 * the settings that differ from their value. `filled` is what the forms fill in by themselves,
 * `settings` what the person set.
 */
export const messageInputValues = (
  { input, asked }: Pick<MessageParameters, "input" | "asked">,
  { filled, settings }: { filled: Record<string, unknown>; settings: Record<string, unknown> },
): Record<string, unknown> => ({
  ...Object.fromEntries(asked.map((key) => [key, filled[key]])),
  ...changedInputValues(input, input, settings),
});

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

/** The fields whose value differs, each with the one it has in `to`: `undefined` once emptied. */
export function inputChanges(
  from: Record<string, unknown>,
  to: Record<string, unknown>,
): Record<string, unknown> {
  const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])];
  const changed = keys.filter((key) => !sameInputValue(from[key], to[key]));
  return Object.fromEntries(changed.map((key) => [key, to[key]]));
}

/**
 * The organization's input values as a merge patch (RFC 7396, `PATCH …/settings`) from `saved` to
 * `draft`: a changed field carries its value, a removed one `null`, an unchanged one nothing.
 */
export function inputValuesPatch(
  saved: Record<string, unknown>,
  draft: Record<string, unknown>,
): Record<string, unknown> {
  const changes = Object.entries(inputChanges(saved, draft));
  return Object.fromEntries(changes.map(([key, value]) => [key, value ?? null]));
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
