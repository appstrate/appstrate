// SPDX-License-Identifier: Apache-2.0

import { useCallback, useEffect } from "react";
import { useStore } from "zustand";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { linkedSpacePath, rowSpace } from "../lib/across-spaces";
import { chatConversationOf } from "../lib/addresses";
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
import { type SpaceSegment } from "@appstrate/core/dashboard-addresses";

/** The one offered first under « Tous les espaces »; never where a page acts. */
function useLastSpaceId(): string | null {
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  return useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastSpaceOf(s, userId, orgId) : null,
  );
}

/** The one its trigger is about, else the address's, else the last one worked in. */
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

/** A row listed in several spaces passes them all: {@link rowSpace} picks. */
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

/** `goToScope` keeps an open conversation when the new scope holds it. */
export function useSpaceSwitcher() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const address = useAddress();
  const orgId = useCurrentOrgId();

  const goToScope = useCallback(
    (space: SpaceSegment) => {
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

export function useStudioScopeVerdict(): {
  space: SpaceSegment | null;
  verdict: StudioScopeVerdict;
} {
  const space = useStudioSpace();
  const { data: spaces, isError } = useSpaces();
  return { space, verdict: studioScopeVerdict(space, spaces, isError) };
}

/** Remembers the scope and address the gate accepts, never others. */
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
