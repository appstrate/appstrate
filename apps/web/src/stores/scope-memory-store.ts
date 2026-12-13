// SPDX-License-Identifier: Apache-2.0

/**
 * What the app remembers about where the reader works, and never a source of what an address
 * shows (spec §5.3): the address names the organization and the Work shell's space.
 *
 * Persisted (per browser): the last organization (what `/` opens), and per account and
 * organization the last Work scope (`all` or a space: where the organization's home opens the
 * chat or the Studio, and where the Organization shell's links into the Work shell lead) and the
 * last single space (under « Tous les espaces », the space the run stream listens in and the space
 * the role preview offers first; never where a split button starts). In memory (per
 * tab): the last Work address left for the Organization or Account shell (their « Retour »). No
 * request ever reads this store: its scope is the address's or the one its call site names
 * (`lib/request-scope.ts`).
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
export function rememberStudioScope(userId: string, orgId: string, space: StudioSpace): void {
  const key = rememberedScopeKey(userId, orgId);
  rememberEntry(storedLastScope, "lastScope", key, space);
  if (space !== ALL_SPACES) rememberEntry(storedLastSpace, "lastSpace", key, space);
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
