// SPDX-License-Identifier: Apache-2.0

import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import type { SpaceIntegrationDefault } from "@appstrate/shared-types";
import type { IntegrationConnection } from "../hooks/use-integrations";
import type { RunOverridesValue } from "./schedule-payload";
import { sameSet } from "./strings";

/** At the cap (`max`, what an imposed set leaves) an addition is refused and `ids` comes back unchanged. */
export function toggleCapped(
  ids: string[],
  id: string,
  max: number = MAX_CONNECTIONS_PER_INTEGRATION,
): string[] {
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  if (ids.length >= max) return ids;
  return [...ids, id];
}

/** What binds under an imposed set: all of it, in its order, then the additions it lacks. */
export function imposedThenAdded(imposedIds: string[], addedIds: string[]): string[] {
  return [...imposedIds, ...addedIds.filter((id) => !imposedIds.includes(id))];
}

/**
 * A cascade layer's stored set: `null` defers to the next layer, `[]` wins and binds none. Under an
 * imposed set (an admin pin or an enforced default) a launch override or a member pin only adds
 * to it, so there `[]` means no addition and the imposed set still binds.
 */
export type ConnectionSet = string[] | null;

/** `null` removes the key; an emptied map drops `connection_overrides`. */
export function withConnectionOverride(
  overrides: RunOverridesValue,
  integrationId: string,
  connectionIds: ConnectionSet,
): RunOverridesValue {
  const { connection_overrides: picks, ...rest } = overrides;
  const next = { ...picks };
  if (connectionIds !== null) next[integrationId] = connectionIds;
  else delete next[integrationId];
  return Object.keys(next).length > 0 ? { ...rest, connection_overrides: next } : rest;
}

/** Narrowed to declared integrations: the server 400s on any other key. `declared` unloaded keeps every key. */
export function withDeclaredConnections(
  overrides: RunOverridesValue,
  declared: readonly string[] | undefined,
): RunOverridesValue {
  const { connection_overrides: picks, ...rest } = overrides;
  if (!picks || !declared) return overrides;
  const kept = Object.entries(picks).filter(([id]) => declared.includes(id));
  return kept.length > 0 ? { ...rest, connection_overrides: Object.fromEntries(kept) } : rest;
}

export function keepAvailable(ids: string[], availableIds: string[]): string[] {
  return ids.filter((id) => availableIds.includes(id));
}

/**
 * What « Enregistrer » writes for the ticked set, `undefined` when it writes nothing. `ticked` and
 * `stored` hold what is CHOSEN (under an imposed set, the additions alone); `initial` is what the
 * list opened with. Nothing is written while the ticks still show an unset choice untouched (that
 * would pin what the cascade already gives), nor when it equals the stored choice. An empty tick is
 * `emptyValue`: « no addition » under an imposed set, `undefined` elsewhere (« Aucune connexion »
 * is its own action).
 */
export function connectionSetToSave(input: {
  ticked: readonly string[];
  initial: readonly string[];
  stored: ConnectionSet;
  emptyValue: ConnectionSet | undefined;
}): ConnectionSet | undefined {
  const { ticked, initial, stored, emptyValue } = input;
  if (stored === null && sameSet(ticked, initial)) return undefined;
  const value = ticked.length > 0 ? [...ticked] : emptyValue;
  if (value === undefined) return undefined;
  const unchanged = value === null ? stored === null : stored !== null && sameSet(value, stored);
  return unchanged ? undefined : value;
}

/** An integration's stored default, at either level: its set, and whether it is imposed. */
export type StoredDefault = Pick<SpaceIntegrationDefault, "connection_ids" | "enforce">;

/** The organization's default in its read (`connection_ids: null`: none), `null` too while the read is not there. */
export function orgDefaultOf(
  read: { connection_ids: string[] | null; enforce: boolean } | null | undefined,
): StoredDefault | null {
  return read?.connection_ids
    ? { connection_ids: read.connection_ids, enforce: read.enforce }
    : null;
}

/** An integration's default as its editor holds it: members choose (none), soft, or enforced. */
export interface DefaultDraft {
  connection_ids: string[];
  mode: "choice" | "default" | "forced";
}

/** The draft a stored default (`null`: none) opens. */
export function defaultDraft(stored: StoredDefault | null): DefaultDraft {
  if (!stored) return { connection_ids: [], mode: "choice" };
  return { connection_ids: stored.connection_ids, mode: stored.enforce ? "forced" : "default" };
}

/**
 * « Rétablir » on a space's own default: removes it (`save(null)`), then, once removed, drops the
 * draft (`discard`), which saved would write it back. A refusal keeps the draft (it is toasted).
 */
export function restoreDefault(
  save: (value: null) => Promise<unknown>,
  discard: () => void,
): Promise<void> {
  return save(null).then(discard, () => {});
}

/** Two defaults binding the same: the same set (any order), enforced alike. */
export function sameDefault(a: StoredDefault, b: StoredDefault | null): boolean {
  return b !== null && a.enforce === b.enforce && sameSet(a.connection_ids, b.connection_ids);
}

/**
 * The `settings` sentence saying what returning a team space to the organization's default
 * (`organization`, `null`: none) does once its `own` is deleted, `null` when nothing. As the server
 * applies it: no default left may clear member choices and disables the schedules it no longer
 * names; an enforced default on either side clears every member choice of the integration; going
 * from enforced to soft also disables the schedules that only narrowed the enforced set.
 */
export function defaultResetConsequence(
  organization: StoredDefault | null,
  own: StoredDefault,
): string | null {
  if (organization === null) return "integration.admin.orgDefault.resetConsequence";
  if (own.enforce && !organization.enforce) {
    return "integration.admin.orgDefault.resetClearsChoicesAndSchedules";
  }
  return organization.enforce ? "integration.admin.orgDefault.resetClearsChoices" : null;
}

/** The default a draft writes (the PUT body), `null` for none: « choice », or no connection ticked. */
export function defaultToSave(draft: DefaultDraft): StoredDefault | null {
  if (draft.mode === "choice" || draft.connection_ids.length === 0) return null;
  return { connection_ids: [...draft.connection_ids], enforce: draft.mode === "forced" };
}

/**
 * What the connection picker's « Enregistrer » writes for its ticks: a member's pin
 * (`overrideMode` false) or a schedule's override (true). Under an imposed set (`imposedIds`: an
 * admin pin open to additions) the write holds the additions alone, so an imposed id is dropped
 * from the ticks and from what was stored (one written before the lock opened); unticking every
 * addition is « no addition », which a pin encodes as no pin (`null`) and an override as `[]`.
 * Without an imposed set an empty tick writes nothing. See `connectionSetToSave` for the rest.
 */
export function pickerSetToSave(input: {
  ticked: readonly string[];
  initial: readonly string[];
  stored: ConnectionSet;
  imposedIds: readonly string[];
  overrideMode: boolean;
}): ConnectionSet | undefined {
  const { ticked, initial, stored, imposedIds, overrideMode } = input;
  const additions = (ids: readonly string[]) => ids.filter((id) => !imposedIds.includes(id));
  return connectionSetToSave({
    ticked: additions(ticked),
    initial: additions(initial),
    stored: stored === null ? null : additions(stored),
    emptyValue: imposedIds.length > 0 ? (overrideMode ? [] : null) : undefined,
  });
}

/**
 * Explicit pick, else the member's pin, then a soft space default, else what the fallback binds.
 * `[]`: a layer chose no connection. `null`: no layer chose and nothing binds.
 */
export function shownConnectionPick(input: {
  explicitIds: ConnectionSet;
  memberPinIds: ConnectionSet;
  softDefaultIds: string[];
  resolvedIds: string[];
}): ConnectionSet {
  const chosen = input.explicitIds ?? input.memberPinIds;
  if (chosen !== null) return chosen;
  const bound = input.softDefaultIds.length > 0 ? input.softDefaultIds : input.resolvedIds;
  return bound.length > 0 ? bound : null;
}

/** The resolver refuses such a set rather than bind what is left, so the picker names them. */
export function unavailableConnectionIds(storedIds: string[], candidateIds: string[]): string[] {
  return storedIds.filter((id) => !candidateIds.includes(id));
}

/**
 * `boundIds` plus `createdId`; `replacing` is swapped 1-for-1. At the cap (`max`, what an
 * imposed set leaves) `boundIds` comes back unchanged.
 */
export function placeCreatedConnection(input: {
  boundIds: string[];
  createdId: string;
  replacing?: string;
  max?: number;
}): string[] {
  const { boundIds, createdId, replacing, max = MAX_CONNECTIONS_PER_INTEGRATION } = input;
  if (replacing !== undefined && boundIds.includes(replacing)) {
    return boundIds.map((id) => (id === replacing ? createdId : id));
  }
  return boundIds.length >= max ? boundIds : [...boundIds, createdId];
}

/** Admin pickers list org-wide shared connections whose labels can collide across members, so the owner is part of the identity. */
export function connectionOptionLabel(
  c: Pick<IntegrationConnection, "label" | "owner_name">,
): string {
  return c.owner_name ? `${c.label} — ${c.owner_name}` : c.label;
}

/** One connection of a pin, by name. */
export interface PinConnectionEntry {
  id: string;
  label: string;
  /** Not among the connections the pin may name. */
  missing: boolean;
}

/** A pin's connections by name, in its order; `missingLabel` names one `connections` does not hold. */
export function pinConnectionEntries(
  ids: readonly string[],
  connections: readonly Pick<IntegrationConnection, "id" | "label" | "owner_name">[],
  missingLabel: string,
): PinConnectionEntry[] {
  return ids.map((id) => {
    const connection = connections.find((c) => c.id === id);
    return connection
      ? { id, label: connectionOptionLabel(connection), missing: false }
      : { id, label: missingLabel, missing: true };
  });
}

/** The entries as one line of text. */
export function pinConnectionsText(entries: readonly PinConnectionEntry[]): string {
  return entries.map((entry) => entry.label).join(" · ");
}
