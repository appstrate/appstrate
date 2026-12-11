// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useStore } from "zustand";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { linkedSpacePath, rowSpace } from "../lib/across-spaces";
import {
  ALL_SPACES,
  isSheetAddress,
  isSpaceId,
  studioPath,
  type StudioSpace,
} from "../lib/addresses";
import { spaceSwitchTarget } from "../lib/scope-switch";
import { isSpaceEnterable } from "../lib/space-lists";
import {
  agentsKeys,
  packageKeys,
  paginatedRunsKeys,
  persistenceKeys,
  runKeys,
  scheduleKeys,
  spansSpaces,
} from "../lib/query-keys";
import { authStore } from "../stores/auth-store";
import {
  lastSpaceOf,
  rememberStudioScope,
  scopeMemoryStore,
  setActingSpace,
} from "../stores/scope-memory-store";
import { useAddress, useCurrentOrgId, useCurrentSpaceId } from "./use-scope";
import { useOwnPersonalSpaceId, useSpaces } from "./use-spaces";

export { useCurrentSpaceId } from "./use-scope";

/** Whether the space the page acts in is the caller's own personal space. */
/**
 * The last single space the reader worked in, in this organization (spec §5.3): what a button that
 * must pick a space offers first. Never what a page shows.
 */
export function useLastSpaceId(): string | null {
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  return useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastSpaceOf(s, userId, orgId) : null,
  );
}

/**
 * The space a dialog that picks one offers first: the one its trigger is about, else the one the
 * address names, else the last one worked in (the Organization frame names none).
 */
export function useSpaceOfferedFirst(about?: string | null): string | null {
  const current = useCurrentSpaceId();
  const last = useLastSpaceId();
  return about ?? current ?? last;
}

export function useInOwnPersonalSpace(): boolean {
  const working = useCurrentSpaceId();
  const { spaceId } = useOwnPersonalSpaceId();
  return working !== null && working === spaceId;
}

/**
 * Where a row opens: `path` (a Studio address) kept under « Tous les espaces » when its route
 * accepts that scope, else retargeted to the row's space (`linkedSpacePath`); in a single-space
 * address a row of another space opens in its own. A row listed in several spaces passes them all
 * and, in a single-space address, opens in {@link rowSpace}.
 */
export function useSpaceLink(): (
  path: string,
  space: string | readonly string[] | undefined,
) => string {
  const currentSpaceId = useCurrentSpaceId();
  return useCallback(
    (path, space) =>
      linkedSpacePath(path, typeof space === "object" ? rowSpace(space, currentSpaceId) : space),
    [currentSpaceId],
  );
}

// Flat, space-less query-key prefixes dropped on space switch. A key that embeds
// the space (typed-client domains via `useOrgScope`, chat's
// `["chat", "sessions", spaceFilter]`) refetches by itself and must NOT be listed;
// a list across spaces (`spansSpaces`) does not depend on the current one and is kept.
const SPACE_SCOPED_KEYS = new Set<string>(
  [
    packageKeys.all,
    agentsKeys.all,
    persistenceKeys.all,
    runKeys.all,
    runKeys.logsAll,
    paginatedRunsKeys.all,
    scheduleKeys.listAll,
    scheduleKeys.detailAll,
    scheduleKeys.runsAll,
  ].map(([root]) => root),
);

/** Whether a space switch drops this cache entry. Exported for its test. */
export function droppedOnSpaceSwitch(queryKey: readonly unknown[]): boolean {
  const [root] = queryKey;
  return typeof root === "string" && SPACE_SCOPED_KEYS.has(root) && !spansSpaces(queryKey);
}

/**
 * Moves the chat's target space. Its reads are keyed on it: skipping the cache reset would serve
 * rows keyed on the previous space as the new one's.
 */
function selectActingSpace(queryClient: QueryClient, orgId: string, spaceId: string | null): void {
  if ((scopeMemoryStore.getState().acting[orgId] ?? null) === spaceId) return;
  setActingSpace(orgId, spaceId);
  queryClient.removeQueries({ predicate: (q) => droppedOnSpaceSwitch(q.queryKey) });
}

/**
 * `switchSpace` acts in a space: where the address names one, it moves to the same page in the new
 * space (`spaceSwitchTarget`); where a Work address names none, it moves the acting space and the
 * page stays (under « Tous les espaces » it only names the next write's target, in the chat it
 * moves the chat's target space); from the Organization frame it opens the Studio there. `goToScope` is the space
 * selector's: it changes the Studio's address, « Tous les espaces » included; in the chat it
 * changes the stored scope the chat filters on.
 */
export function useSpaceSwitcher() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const address = useAddress();
  const orgId = useCurrentOrgId();

  const userId = useStore(authStore, (s) => s.user?.id);
  const goToScope = useCallback(
    (space: StudioSpace) => {
      // The chat's filter is the stored scope, not its address: the conversation stays open.
      if (address.frame === "chat") {
        if (!userId || !orgId) return;
        rememberStudioScope(userId, orgId, space);
        if (space !== ALL_SPACES) selectActingSpace(queryClient, orgId, space);
        return;
      }
      navigate(spaceSwitchTarget(location, space));
    },
    [address.frame, userId, orgId, queryClient, navigate, location],
  );

  const switchSpace = useCallback(
    (spaceId: string) => {
      if (!isSpaceId(spaceId)) return;
      if (address.frame === "studio" && address.space !== ALL_SPACES) return goToScope(spaceId);
      // Under « Tous les espaces », the target of the action about to run: no read moves.
      if (address.frame === "studio" && orgId) return setActingSpace(orgId, spaceId);
      if (address.frame === "chat" && orgId) return selectActingSpace(queryClient, orgId, spaceId);
      // A package sheet acts across spaces as « Tous les espaces » does.
      if (isSheetAddress(address) && orgId) return setActingSpace(orgId, spaceId);
      if (address.frame === "organization")
        navigate(studioPath({ org: address.org, space: spaceId }));
    },
    [address, orgId, queryClient, goToScope, navigate],
  );

  return { switchSpace, goToScope };
}

interface ResolvableSpace {
  id: string;
  isDefault: boolean;
  personal: boolean;
  access: string;
}

/**
 * The space to act in where the address names none: the remembered one while enterable, else the
 * default, else a team space (a guest has no default), else the personal one; null when none is.
 */
export function enterableSpaceId(
  remembered: string | null,
  spaces: readonly ResolvableSpace[],
): string | null {
  const enterable = spaces.filter(isSpaceEnterable);
  const pick =
    enterable.find((s) => s.id === remembered) ??
    enterable.find((s) => s.isDefault) ??
    enterable.find((s) => !s.personal) ??
    enterable[0];
  return pick?.id ?? null;
}

/**
 * The Work frame's scope bookkeeping (render inside it): a Studio address is remembered as the last
 * scope; in the chat its target space is seeded from the last single space, else the default
 * (`enterableSpaceId`), and dropped once it stops being enterable; under « Tous les espaces » an
 * action's target is forgotten when the page changes.
 */
export function useWorkScope(): void {
  const queryClient = useQueryClient();
  const address = useAddress();
  const { pathname } = useLocation();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const acting = useStore(scopeMemoryStore, (s) => (orgId ? (s.acting[orgId] ?? null) : null));
  const last = useLastSpaceId();
  const { data: spaces } = useSpaces();
  const named = address.frame === "studio" ? address.space : null;

  useEffect(() => {
    if (userId && orgId && named) rememberStudioScope(userId, orgId, named);
  }, [userId, orgId, named]);

  // The chat's target space: the remembered one while enterable.
  const chat = address.frame === "chat";
  useEffect(() => {
    if (!chat || !orgId || !spaces) return;
    const next = enterableSpaceId(acting ?? last, spaces);
    if (next !== acting) selectActingSpace(queryClient, orgId, next);
  }, [chat, orgId, spaces, acting, last, queryClient]);

  // Under « Tous les espaces » an action's target lasts until the page changes: the next write of
  // another page names its own (`actInSpace`) or is refused, never sent to the last one's.
  const allSpaces = named === ALL_SPACES;
  useEffect(() => {
    if (allSpaces && orgId) setActingSpace(orgId, null);
  }, [allSpaces, orgId, pathname]);
}
