// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useStore } from "zustand";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { linkedSpacePath, rowSpace } from "../lib/across-spaces";
import { chatConversationOf, type StudioSpace } from "../lib/addresses";
import { spaceSwitchTarget } from "../lib/scope-switch";
import { studioScopeVerdict, workReturnAddress, type StudioScopeVerdict } from "../lib/space-lists";
import { conversationSpacesOf } from "../lib/conversation-spaces";
import { authStore } from "../stores/auth-store";
import {
  lastSpaceOf,
  rememberStudioScope,
  rememberWorkAddress,
  scopeMemoryStore,
} from "../stores/scope-memory-store";
import { useAddress, useCurrentOrgId, useCurrentSpaceId, useStudioSpace } from "./use-scope";
import { useOwnPersonalSpaceId, useSpaces } from "./use-spaces";

/**
 * The last single space the reader worked in, in this organization: under « Tous les espaces »
 * the space the run stream listens in and the space the role preview offers first
 * (`useSpaceOfferedFirst`). Never what a page shows, nor where a split button starts.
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
 * address names, else the last one worked in (the Organization shell names none).
 */
export function useSpaceOfferedFirst(about?: string | null): string | null {
  const current = useCurrentSpaceId();
  const last = useLastSpaceId();
  return about ?? current ?? last;
}

/** Whether the space the page acts in is the caller's own personal space. */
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

/**
 * `goToScope` is the space selector's: it changes the Work address, « Tous les espaces » included,
 * keeping an open conversation when the new scope holds it.
 */
export function useSpaceSwitcher() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const address = useAddress();
  const orgId = useCurrentOrgId();

  const goToScope = useCallback(
    (space: StudioSpace) => {
      const conversation = chatConversationOf(address);
      const touched =
        conversation !== null && orgId
          ? conversationSpacesOf(queryClient, orgId, conversation)
          : undefined;
      navigate(spaceSwitchTarget(location, space, touched));
    },
    [address, orgId, queryClient, navigate, location],
  );

  return { goToScope };
}

/** The Studio address's space segment and the scope gate's verdict on it (`studioScopeVerdict`). */
export function useStudioScopeVerdict(): {
  space: StudioSpace | null;
  verdict: StudioScopeVerdict;
} {
  const space = useStudioSpace();
  const { data: spaces, isError } = useSpaces();
  return { space, verdict: studioScopeVerdict(space, spaces, isError) };
}

/**
 * The Work shell's scope bookkeeping (render inside it, above the scope gate): the scope and the
 * address the gate accepts are remembered (the last scope, the other shells' « Retour »), never
 * ones it refuses.
 */
export function useWorkScope(): void {
  const { pathname, search, hash } = useLocation();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const { space, verdict } = useStudioScopeVerdict();
  const accepted = verdict === "accepted" ? space : null;
  const returnAddress = workReturnAddress(verdict, `${pathname}${search}${hash}`);

  useEffect(() => {
    if (userId && orgId && accepted) rememberStudioScope(userId, orgId, accepted);
  }, [userId, orgId, accepted]);

  useEffect(() => {
    if (orgId && returnAddress) rememberWorkAddress(orgId, returnAddress);
  }, [orgId, returnAddress]);
}
