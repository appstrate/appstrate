// SPDX-License-Identifier: Apache-2.0

/**
 * Wire-shape rules shared by every surface that can launch a run: the agent run,
 * the answer to a run that asked, the inline run (+ validate), the remote run and
 * schedule create/update. A surface that accepts a map imports its rule from here.
 *
 *   - `connection_overrides`: all five take {@link connectionOverridesSchema}
 *     and refuse an undeclared key through {@link connectionOverrideRefusals}.
 *     The remote surface adds a rule of its own in `run-creation.ts`: a remote
 *     run binds one connection per integration (`remote_binds_one_connection`).
 *   - `dependency_overrides`: the agent run, the remote run and schedules take
 *     {@link dependencyOverridesSchema}; an inline run declares none, its
 *     manifest stating its own versions, nor does an answer, which keeps those
 *     of the run that asked.
 *   - `message`: the agent run, the answer and the inline run take
 *     {@link runMessageSchema}; a schedule and the remote run, which send no
 *     file, take a text alone.
 *   - `input`: the agent run, the inline run and the remote run take
 *     {@link runInputSchema}; the Responses API reads with it the JSON text sent to an agent that
 *     takes no message.
 */

import { z } from "zod";
import { launchMessageSchema } from "@appstrate/core/agent-message";
import {
  collectOverridableDependencyIds,
  parseManifestIntegrations,
} from "@appstrate/core/dependencies";
import { isProtectedTag, isValidDistTag } from "@appstrate/core/dist-tags";
import type { OverrideRefusalCode } from "@appstrate/core/integration";
import { isValidRange } from "@appstrate/core/semver";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { ApiError, validationFailed, type ValidationFieldError } from "./errors.ts";
import { connectionIdSetSchema } from "./connection-set.ts";
import { VERSION_SELECTOR_DRAFT } from "../services/agent-version-resolver.ts";

/** An option of a launch, one that holds nothing being absent. */
export function presentOrUndefined<T extends object>(value: T | undefined): T | undefined {
  return value && Object.keys(value).length > 0 ? value : undefined;
}

/** What is said to the agent, its text made storable. */
export const runMessageSchema = launchMessageSchema.extend({
  text: z.string().overwrite(toPgSafe).optional(),
});

/** A run's input: an object made storable, less a `__proto__` key, which a record parse drops. */
export const runInputSchema = z.record(z.string(), z.unknown()).overwrite(toPgSafe);

/**
 * Per-integration connection picks: `{ "@scope/integration": ["<connection_id>", ...] }`.
 *
 * The uuid gate keeps a malformed id off the uuid column, where Postgres would
 * reject the query instead of the resolver refusing the pick.
 *
 * It is also owned here rather than by the launch: `POST /api/runs/inline/validate`
 * launches nothing, so the guard would have no owner there and the validator
 * would disagree with the launch on the same body.
 */
export const connectionOverridesSchema = z.record(z.string(), connectionIdSetSchema);

/**
 * A run-scoped dependency override value is valid when it is the literal
 * `draft` selector OR a resolvable version spec (semver range / exact version
 * via `isValidRange`, or a dist-tag name). The other protected names
 * (`published`, `latest`) carry no per-dependency override meaning
 * (`isProtectedTag`): `published` names no tag at all, and `latest` is the
 * platform's own pointer — what a dependency resolves to when nothing pins it,
 * not something a pin says. Accepting either would let a value 400 should
 * reject sail through the gate and die later as a confusing 422. Reject them
 * syntactically so the caller gets a clean 400.
 * Deep "does this version exist" checks happen at resolution time (422
 * `dependency_unresolved`); this is the cheap syntactic gate.
 */
function isValidDependencyOverride(value: string): boolean {
  if (value === VERSION_SELECTOR_DRAFT) return true;
  if (isProtectedTag(value)) return false;
  return isValidRange(value) || isValidDistTag(value);
}

/**
 * Per-dependency version overrides: `{ "@scope/dep": "draft" | "<spec>" }`.
 * Keys may name a declared skill OR integration; which ones needs the manifest:
 * {@link assertDependencyOverrideKeysDeclared}.
 */
export const dependencyOverridesSchema = z.record(
  z.string(),
  z
    .string()
    .refine(
      isValidDependencyOverride,
      'must be "draft" or a valid version spec (semver range or dist-tag)',
    ),
);

/**
 * Refuse a `dependency_overrides` KEY that names nothing the effective
 * manifest declares — `400`, naming the offending key.
 *
 * The rule the schema above cannot state: which ids are legal depends on the
 * agent, not on the shape of the map, so it needs the resolved manifest and
 * cannot be a Zod refinement. It lives HERE, at the wire boundary, rather than
 * only in `freezeRunSpawnDependencies` deep on the run hot path, because every
 * caller that gates AUTHORITY over a `draft` entry sits between the two: with
 * the key gate downstream, a typo in a dependency id comes back as "you may not
 * write that package" instead of "there is no such dependency here", sending
 * its reader after a grant they do not need. FORM comes first — whether the key
 * means anything at all is decided before whose it is — on every surface that
 * launches or schedules a run.
 *
 * The manifest must be the EFFECTIVE one — the definition the launch will
 * actually execute — because a draft and a published version declare different
 * dependencies, and judging against the wrong one either refuses a legal
 * override or admits a dead one.
 */
export function assertDependencyOverrideKeysDeclared(
  manifest: Record<string, unknown>,
  overrides: Readonly<Record<string, string>> | null | undefined,
): void {
  if (!overrides) return;
  const declared = collectOverridableDependencyIds(manifest);
  const unknownKey = Object.keys(overrides).find((key) => !declared.has(key));
  if (unknownKey === undefined) return;
  throw overrideRefusal({
    field: "dependency_overrides",
    key: unknownKey,
    code: "undeclared_dependency_override",
    message: `${unknownKey} is not a skill or integration this agent declares — remove the key`,
  }).error;
}

/** One refused override key: a `validation_failed` item on `<field>.<key>`, whatever the map. */
function overrideRefusal(r: {
  field: "connection_overrides" | "dependency_overrides";
  key: string;
  code: OverrideRefusalCode;
  message: string;
}): OverrideKeyRefusal {
  const item = { field: `${r.field}.${r.key}`, code: r.code, message: r.message };
  return { key: r.key, item, error: validationFailed([item]) };
}

/**
 * Refuses a `connection_overrides` KEY the EFFECTIVE manifest does not declare
 * (`undeclared_connection_override`): the resolver would drop it and bind a lower cascade layer
 * instead. A VALUE is the resolver's to judge: `[]` on a `required` integration binds an imposed
 * set whole (it adds nothing), and is `required_integration_unbound` only where nothing imposes one.
 */
export function assertConnectionOverridesAllowed(
  manifest: Record<string, unknown>,
  overrides: Readonly<Record<string, readonly unknown[]>> | null | undefined,
): void {
  const first = connectionOverrideRefusals(manifest, overrides)[0];
  if (first) throw first.error;
}

interface OverrideKeyRefusal {
  key: string;
  /** The entry an accumulating validator collects. */
  item: ValidationFieldError & { code: OverrideRefusalCode };
  /** The 400 a fail-fast surface throws. */
  error: ApiError;
}

/** Every key {@link assertConnectionOverridesAllowed} refuses. */
export function connectionOverrideRefusals(
  manifest: Record<string, unknown>,
  overrides: Readonly<Record<string, readonly unknown[]>> | null | undefined,
): OverrideKeyRefusal[] {
  if (!overrides) return [];
  const ids = new Set(parseManifestIntegrations(manifest).map((entry) => entry.id));
  return Object.keys(overrides)
    .filter((key) => !ids.has(key))
    .map((key) =>
      overrideRefusal({
        field: "connection_overrides",
        key,
        code: "undeclared_connection_override",
        message: `${key} is not an integration this agent declares — remove the key`,
      }),
    );
}
