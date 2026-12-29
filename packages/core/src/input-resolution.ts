// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * Unified input resolution — the single place the platform decides what an
 * agent run actually receives in `input`.
 *
 * An AFPS manifest declares ONE parameter schema (`input`). Whether a value is
 * asked at every launch or set once and reused is a platform concern, not a
 * manifest concern: it is expressed as stored values plus per-field locks on
 * `space_packages`.
 *
 * The layers, last one wins:
 *
 *   author default   (manifest `input.schema` JSON Schema `default` keyword)
 *     -> editor default   (`space_packages.input_settings.values`)
 *       -> the overlay   (the one source of values this launch carries)
 *
 * The merge is a shallow per-property overlay: a layer either supplies a
 * top-level property or it does not. There is no deep merge — a property's
 * value is owned by exactly one layer, which is what makes "which layer did
 * this come from" answerable at every call site.
 *
 * ## Why the overlay names its origin instead of being a named field
 *
 * Every launch carries exactly ONE source of values above the editor layer,
 * but not the same one: a manual launch (and every local `appstrate run`)
 * carries the caller's input, while a scheduled fire carries the schedule's
 * frozen values (`package_schedules.input`) and no caller input at all —
 * nobody is at the keyboard when the cron ticks. A pair of named
 * `callerInput` / `scheduleValues` fields would leave every call site passing
 * one and omitting the other, and the CLI passing a field it can never fill.
 * One `overlay` carrying its own {@link InputOverlayOrigin} says the same
 * thing once, and lets the refusal below quote the source the caller must
 * actually edit.
 *
 * ## Why the error is injected
 *
 * Refusing a locked field is a resolution rule, but the *shape* of the refusal
 * belongs to the host: `apps/api` owes the caller its `ApiError(400,
 * "locked_input_field")` problem document, the CLI owes its own error type on
 * a terminal. Core owns the rule and asks the host for the error to throw, so
 * neither host has to re-derive the rule to keep its own error surface.
 */

import {
  authorDefaults,
  getOrderedKeys,
  isFileField,
  type JSONSchemaObject,
  type SchemaWrapper,
} from "./form.ts";

/**
 * Where an overlay's values came from. Quoted verbatim in the locked-field
 * refusal, so it reads as the thing the caller must edit ("remove it from the
 * schedule input").
 */
export type InputOverlayOrigin = "schedule input" | "input";

/**
 * The one source of values layered ABOVE the editor's stored values, and
 * therefore subject to the editor's locks.
 */
export interface InputOverlay {
  /** Named in the refusal when this overlay sets a locked field. */
  readonly origin: InputOverlayOrigin;
  /** The values this source supplies; `undefined` when it supplied none. */
  readonly values: Record<string, unknown> | undefined;
}

/**
 * Builds the error thrown when an overlay sets a locked field. Supplied by the
 * host so the refusal carries the host's own error type.
 */
export type LockedFieldErrorFactory = (field: string, origin: InputOverlayOrigin) => Error;

/** The layers of one run's input, in precedence order. */
export interface InputLayers {
  /** `manifest.input.schema` — its `default` keywords are the author layer. */
  schema?: JSONSchemaObject | undefined;
  /**
   * `space_packages.input_settings.values` — values the editor stored
   * once. Absent for a target with no space row behind it.
   */
  editorDefaults?: Record<string, unknown> | undefined;
  /** `space_packages.input_settings.locked` — fields no overlay may set. */
  lockedFields?: readonly string[] | undefined;
  /** The source above the editor layer — see {@link InputOverlay}. */
  overlay: InputOverlay;
  /** Host-supplied error for a locked field the overlay tried to set. */
  lockedFieldError: LockedFieldErrorFactory;
}

/**
 * Refuse an attempt to set a locked field.
 *
 * Locking a field means its value is decided by the editor, so a launch that
 * tries to set it is not silently ignored — silently dropping a value the
 * caller sent is how a run does something other than what was asked. The
 * offending field is named so the caller can fix the request.
 */
export function assertFieldsUnlocked(
  overlay: InputOverlay,
  lockedFields: readonly string[] | undefined,
  lockedFieldError: LockedFieldErrorFactory,
): void {
  if (!overlay.values || !lockedFields || lockedFields.length === 0) return;
  const locked = new Set(lockedFields);
  for (const key of Object.keys(overlay.values)) {
    if (locked.has(key)) throw lockedFieldError(key, overlay.origin);
  }
}

/**
 * Collapse the layers into the input a run executes with.
 *
 * Throws whatever `lockedFieldError` builds when the overlay names a locked
 * field.
 */
export function resolveEffectiveInput(layers: InputLayers): Record<string, unknown> {
  assertFieldsUnlocked(layers.overlay, layers.lockedFields, layers.lockedFieldError);

  return {
    ...authorDefaults(layers.schema),
    ...(layers.editorDefaults ?? {}),
    ...(layers.overlay.values ?? {}),
  };
}

/**
 * Drop the locked keys from a set of values.
 *
 * Used wherever values are REPLAYED rather than set: a `rerun_from` replay
 * (the caller sent a run id, not values), a schedule saved before a field was
 * locked, a launch form pre-fill. Replaying them verbatim would be refused on
 * every field locked since; dropping the locked keys lets them resolve from
 * the current editor value, which is exactly what a fresh launch would do.
 */
export function withoutLockedFields(
  values: Record<string, unknown>,
  lockedFields: readonly string[] | undefined,
): Record<string, unknown> {
  if (!lockedFields || lockedFields.length === 0) return values;
  const locked = new Set(lockedFields);
  return Object.fromEntries(Object.entries(values).filter(([key]) => !locked.has(key)));
}

// ─── Launch contract ─────────────────────────────────────────────────────────

/**
 * The per-space layer as it travels on the wire next to the schema
 * (`AgentDetail.input`): the editor's stored values and the fields no caller
 * may set at launch.
 */
export interface AgentInputSettings {
  /** Values the editor stored once for this space. */
  values: Record<string, unknown>;
  /** Fields no caller may set at launch. */
  locked_fields: string[];
}

/**
 * The three launch states of an agent's input fields, as ordered key lists.
 *
 * - `locked` — decided by the editor; never sent (400 `locked_input_field`).
 * - `prefilled` — has a value behind it already (author `default` or a stored
 *   value); a launch may omit it.
 * - `prompted` — nothing decides it yet; the caller has to supply it.
 */
export interface InputFieldPartition {
  locked: string[];
  prefilled: string[];
  prompted: string[];
}

/**
 * The value each field resolves to before the caller says anything: the
 * author's `default` overlaid by the editor's stored value — layers 1 and 2 of
 * {@link resolveEffectiveInput}. A field neither layer supplies stays absent
 * rather than becoming `null`.
 */
export function resolvedInputDefaults(
  wrapper: SchemaWrapper | undefined,
  settings: AgentInputSettings,
): Record<string, unknown> {
  return { ...authorDefaults(wrapper?.schema), ...settings.values };
}

/**
 * Split the schema's top-level fields into the three launch states, in
 * presentation order (`property_order`, then the rest).
 */
export function partitionInputFields(
  wrapper: SchemaWrapper | undefined,
  settings: AgentInputSettings,
): InputFieldPartition {
  const locked = new Set(settings.locked_fields);
  const decided = resolvedInputDefaults(wrapper, settings);
  const partition: InputFieldPartition = { locked: [], prefilled: [], prompted: [] };
  const keys = wrapper?.schema?.properties
    ? getOrderedKeys(wrapper.schema, wrapper.property_order)
    : [];
  for (const key of keys) {
    if (locked.has(key)) partition.locked.push(key);
    else if (decided[key] !== undefined) partition.prefilled.push(key);
    else partition.prompted.push(key);
  }
  return partition;
}

// ─── A message to an agent ───────────────────────────────────────────────────

/** An agent's input as `GET /api/packages/agents/{scope}/{name}` serves it to a launcher. */
export type AgentLaunchInput = SchemaWrapper &
  Pick<AgentInputSettings, "locked_fields"> & {
    /** `sources` names every field a level gives, `values` only those the reader is shown. */
    in_force: { values: Record<string, unknown>; sources: Record<string, unknown> };
  };

type MessageInput = Partial<SchemaWrapper> & Pick<AgentInputSettings, "locked_fields">;

/** The field a text sent to the agent goes to: the one its input names, if declared, open and not a file. */
export function textField({
  schema,
  message_field: field,
  locked_fields,
}: MessageInput): string | undefined {
  if (field === undefined || locked_fields.includes(field)) return undefined;
  const property = schema?.properties?.[field];
  return property && !isFileField(property) ? field : undefined;
}

/**
 * {@link textField}, when it takes the text as it is. A caller that reads the JSON a text holds can
 * fill an object or a list; the launch makes of a text neither of these nor `null`.
 */
export function rawTextField(input: MessageInput): string | undefined {
  const field = textField(input);
  if (field === undefined) return undefined;
  const types = [input.schema!.properties[field]!.type].flat();
  const takesNoText = types.every((type) => ["object", "array", "null"].includes(type!));
  return takesNoText ? undefined : field;
}

/**
 * The required fields a launch with `values` would be refused for missing, `""` and `null` being no
 * value: `open`, which the caller can fill, and `locked`, which no launch can. A file field is
 * neither, the launch not requiring one and a conversation giving back those of its earlier messages,
 * nor is a field whose value the reader is not shown.
 */
export function missingRequiredFields(
  input: AgentLaunchInput,
  values: Record<string, unknown> = {},
): { open: string[]; locked: string[] } {
  const { schema, locked_fields, in_force } = input;
  const given: Record<string, unknown> = {
    ...resolvedInputDefaults(input, { values: in_force.values, locked_fields }),
    ...values,
  };
  const missing = (schema.required ?? []).filter((field) => {
    if (isFileField(schema.properties?.[field])) return false;
    if (field in in_force.sources && !(field in in_force.values)) return false;
    return (given[field] ?? "") === "";
  });
  return {
    open: missing.filter((field) => !locked_fields.includes(field)),
    locked: missing.filter((field) => locked_fields.includes(field)),
  };
}

/** The fields a file of a message can go to, in presentation order. */
export function openFileFields(input: AgentLaunchInput): string[] {
  const { schema, property_order, locked_fields } = input;
  return getOrderedKeys(schema, property_order).filter(
    (key) => isFileField(schema.properties[key]) && !locked_fields.includes(key),
  );
}
