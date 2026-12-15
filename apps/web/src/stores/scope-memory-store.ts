// SPDX-License-Identifier: Apache-2.0

/**
 * What the app remembers about where the reader works, never a source of what an address shows
 * (spec §5.3), and never read by a request (`lib/request-scope.ts`).
 *
 * Persisted (per browser): the last organization (what `/` opens), and per account and
 * organization the last Work scope (`all` or a space: where the organization's home and the
 * Organization shell's links into Work lead) and the last single space (under « Tous les espaces »,
 * where the run stream listens and the space the role preview offers first; never where a split
 * button starts). In memory (per tab): the last Work address left for the Organization or Account
 * shell (their « Retour »).
 */

import { createStore } from "zustand/vanilla";
import { isPlainObject } from "@appstrate/core/safe-json";
import {
  LOCAL_STORAGE_KEYS,
  createLocalStore,
  jsonCodec,
  scalarCodec,
} from "@appstrate/ui/local-storage";
import {
  ALL_SPACES,
  isSpaceId,
  parseSpaceSegment,
  type SpaceSegment,
} from "@appstrate/core/dashboard-addresses";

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

type RememberedMap = "lastScope" | "lastSpace";

/**
 * Files `value` under `key` in the PERSISTED map, judged against it rather than this tab's copy:
 * another tab may have written since, so the tab's copy saying `value` already proves nothing.
 * The tab's copy then follows the persisted map.
 */
function rememberEntry(
  store: typeof storedLastScope,
  map: RememberedMap,
  key: string,
  value: string,
): void {
  const persisted = store.read();
  if (persisted[key] !== value) {
    const next = { ...persisted, [key]: value };
    store.write(next);
    scopeMemoryStore.setState({ [map]: next });
  } else if (scopeMemoryStore.getState()[map][key] !== value) {
    scopeMemoryStore.setState({ [map]: persisted });
  }
}

interface ScopeMemoryState {
  lastOrgId: string | null;
  lastScope: Record<string, string>;
  lastSpace: Record<string, string>;
  /** The last Work address the reader left, per organization id. */
  workReturn: Record<string, string>;
}

export const scopeMemoryStore = createStore<ScopeMemoryState>()(() => ({
  lastOrgId: storedLastOrg.read(),
  lastScope: storedLastScope.read(),
  lastSpace: storedLastSpace.read(),
  workReturn: {},
}));

/** Remembers the organization opened last, judged against the persisted value (`rememberEntry`). */
export function rememberOrg(orgId: string | null): void {
  if (storedLastOrg.read() !== orgId) storedLastOrg.write(orgId);
  if (scopeMemoryStore.getState().lastOrgId !== orgId)
    scopeMemoryStore.setState({ lastOrgId: orgId });
}

/** Remembers the Studio scope an address opened; a single space is also the last space. */
export function rememberStudioScope(userId: string, orgId: string, space: SpaceSegment): void {
  const key = rememberedScopeKey(userId, orgId);
  rememberEntry(storedLastScope, "lastScope", key, space);
  if (space !== ALL_SPACES) rememberEntry(storedLastSpace, "lastSpace", key, space);
}

/** The remembered Studio scope, `null` when none was remembered or it is malformed. */
export function lastScopeOf(
  state: Pick<ScopeMemoryState, "lastScope">,
  userId: string,
  orgId: string,
): SpaceSegment | null {
  return parseSpaceSegment(state.lastScope[rememberedScopeKey(userId, orgId)]);
}

export function lastSpaceOf(
  state: Pick<ScopeMemoryState, "lastSpace">,
  userId: string,
  orgId: string,
): string | null {
  const id = state.lastSpace[rememberedScopeKey(userId, orgId)];
  return isSpaceId(id) ? id : null;
}

export function rememberWorkAddress(orgId: string, address: string): void {
  const { workReturn } = scopeMemoryStore.getState();
  if (workReturn[orgId] === address) return;
  scopeMemoryStore.setState({ workReturn: { ...workReturn, [orgId]: address } });
}

/** Session teardown: what the next account must not inherit in this tab. The persisted maps are keyed by account. */
export function forgetScopeMemory(): void {
  rememberOrg(null);
  scopeMemoryStore.setState({ workReturn: {} });
}
