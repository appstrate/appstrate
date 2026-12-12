// SPDX-License-Identifier: Apache-2.0

/**
 * What the app remembers about where the reader works, and never a source of what an address
 * shows (spec §5.3): the address names the organization and the Work frame's space.
 *
 * Persisted (per browser): the last organization (what `/` opens), and per account and
 * organization the last Work scope (`all` or a space: where the organization's home opens the
 * chat or the Studio, and where the Organization frame's links into the Work frame lead) and the
 * last single space (what the split buttons « Lancer » / « Ajouter à » default to). In memory (per
 * tab): the « acting space », the transient target `actInSpace` names for the writes of the
 * action it runs under « Tous les espaces » or on a package sheet, put back when that action
 * settles (`leaseActingSpace`) and forgotten when the page changes; never what a page reads
 * (`lib/request-scope.ts`) — and the last Work address left for the Organization or Account frame
 * (their « Retour »).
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
  /**
   * Per organization id, the space the next write targets where the address names none (« Tous les
   * espaces », a package sheet): chosen by `actInSpace` for the action it runs, while it runs.
   */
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
  if (space !== ALL_SPACES && state.lastSpace[key] !== space) {
    scopeMemoryStore.setState({ lastSpace: writeEntry(storedLastSpace, key, space) });
  }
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

/** The acting space of `orgId`: the next write's target where the address names none; read by the request middleware. */
export function actingSpaceOf(orgId: string): string | null {
  return scopeMemoryStore.getState().acting[orgId] ?? null;
}

/** Per organization id, the actions holding an acting space and the target from before the first. */
const actingLeases = new Map<string, { baseline: string | null; open: number }>();

/**
 * Makes `spaceId` the acting space of `orgId` for one action; the returned release (idempotent)
 * ends it. When the last action holding one ends, the target from before the first comes back
 * (none under « Tous les espaces », the space a package sheet reads in).
 */
export function leaseActingSpace(orgId: string, spaceId: string): () => void {
  const lease = actingLeases.get(orgId) ?? { baseline: actingSpaceOf(orgId), open: 0 };
  lease.open++;
  actingLeases.set(orgId, lease);
  setActingSpace(orgId, spaceId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lease.open--;
    if (lease.open > 0 || actingLeases.get(orgId) !== lease) return;
    actingLeases.delete(orgId);
    setActingSpace(orgId, lease.baseline);
  };
}

export function rememberWorkAddress(orgId: string, address: string): void {
  const { workReturn } = scopeMemoryStore.getState();
  if (workReturn[orgId] === address) return;
  scopeMemoryStore.setState({ workReturn: { ...workReturn, [orgId]: address } });
}

/** Session teardown: what the next account must not inherit in this tab. The persisted maps are keyed by account. */
export function forgetScopeMemory(): void {
  rememberOrg(null);
  actingLeases.clear();
  scopeMemoryStore.setState({ acting: {}, workReturn: {} });
}
