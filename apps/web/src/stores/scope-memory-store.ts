// SPDX-License-Identifier: Apache-2.0

/**
 * What the app remembers about where the reader works, and never a source of what an address
 * shows (spec §5.3): the address names the organization and the Studio's space.
 *
 * Persisted (per browser): the last organization (what `/` opens), and per account and
 * organization the last Studio scope (`all` or a space: what the organization's home and the
 * Studio tab open) and the last single space (what the chat's filter and the split buttons default
 * to). In memory (per tab): the space a Work page acts in when its address names none (« Tous les
 * espaces », the chat), and the last Work address left for the Organization or Account frame (their
 * « Retour »).
 */

import { createStore } from "zustand/vanilla";
import { isPlainObject } from "@appstrate/core/safe-json";
import {
  LOCAL_STORAGE_KEYS,
  createLocalStore,
  jsonCodec,
  scalarCodec,
} from "@appstrate/ui/local-storage";
import { ALL_SPACES, isSpaceId, parseStudioSpace, type StudioSpace } from "../lib/addresses";

/** By account as well as organization: the maps outlive the session, and the next account must not inherit them. */
export function rememberedScopeKey(userId: string, orgId: string): string {
  return `${userId}:${orgId}`;
}

const storedLastOrg = createLocalStore(
  LOCAL_STORAGE_KEYS.lastOrg,
  scalarCodec<string | null>((raw) => raw),
);

const stringMap = jsonCodec((value): Record<string, string> =>
  isPlainObject(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {},
);
const storedLastScope = createLocalStore(LOCAL_STORAGE_KEYS.lastScope, stringMap);
const storedLastSpace = createLocalStore(LOCAL_STORAGE_KEYS.lastSpace, stringMap);

/** Writes `key` in the PERSISTED map, not this tab's copy: another tab may have written since. */
function writeEntry(
  store: typeof storedLastScope,
  key: string,
  value: string,
): Record<string, string> {
  const next = { ...store.read(), [key]: value };
  store.write(next);
  return next;
}

interface ScopeMemoryState {
  lastOrgId: string | null;
  lastScope: Record<string, string>;
  lastSpace: Record<string, string>;
  /** The space a Work page acts in where its address names none, per organization id. */
  acting: Record<string, string>;
  /** The last Work address the reader left, per organization id. */
  workReturn: Record<string, string>;
}

export const scopeMemoryStore = createStore<ScopeMemoryState>()(() => ({
  lastOrgId: storedLastOrg.read(),
  lastScope: storedLastScope.read(),
  lastSpace: storedLastSpace.read(),
  acting: {},
  workReturn: {},
}));

export function rememberOrg(orgId: string | null): void {
  if (scopeMemoryStore.getState().lastOrgId === orgId) return;
  storedLastOrg.write(orgId);
  scopeMemoryStore.setState({ lastOrgId: orgId });
}

/** Remembers the Studio scope an address opened; a single space is also the last space. */
export function rememberStudioScope(userId: string, orgId: string, space: StudioSpace): void {
  const key = rememberedScopeKey(userId, orgId);
  const state = scopeMemoryStore.getState();
  if (state.lastScope[key] !== space) {
    scopeMemoryStore.setState({ lastScope: writeEntry(storedLastScope, key, space) });
  }
  if (space !== ALL_SPACES) rememberSpace(userId, orgId, space);
}

/** Remembers the last single space without touching the Studio scope (a pick in the chat's filter). */
export function rememberSpace(userId: string, orgId: string, spaceId: string): void {
  const key = rememberedScopeKey(userId, orgId);
  if (scopeMemoryStore.getState().lastSpace[key] === spaceId) return;
  scopeMemoryStore.setState({ lastSpace: writeEntry(storedLastSpace, key, spaceId) });
}

/** The remembered Studio scope, `null` when none was remembered or it is malformed. */
export function lastScopeOf(
  state: Pick<ScopeMemoryState, "lastScope">,
  userId: string,
  orgId: string,
): StudioSpace | null {
  return parseStudioSpace(state.lastScope[rememberedScopeKey(userId, orgId)]);
}

export function lastSpaceOf(
  state: Pick<ScopeMemoryState, "lastSpace">,
  userId: string,
  orgId: string,
): string | null {
  const id = state.lastSpace[rememberedScopeKey(userId, orgId)];
  return isSpaceId(id) ? id : null;
}

export function setActingSpace(orgId: string, spaceId: string | null): void {
  const { acting } = scopeMemoryStore.getState();
  if ((acting[orgId] ?? null) === spaceId) return;
  const next = { ...acting };
  if (spaceId) next[orgId] = spaceId;
  else delete next[orgId];
  scopeMemoryStore.setState({ acting: next });
}

/** The space a Work page of `orgId` acts in where its address names none; read by the request middleware. */
export function actingSpaceOf(orgId: string): string | null {
  return scopeMemoryStore.getState().acting[orgId] ?? null;
}

export function rememberWorkAddress(orgId: string, address: string): void {
  const { workReturn } = scopeMemoryStore.getState();
  if (workReturn[orgId] === address) return;
  scopeMemoryStore.setState({ workReturn: { ...workReturn, [orgId]: address } });
}

/** Session teardown: what the next account must not inherit in this tab. The persisted maps are keyed by account. */
export function forgetScopeMemory(): void {
  rememberOrg(null);
  scopeMemoryStore.setState({ acting: {}, workReturn: {} });
}
