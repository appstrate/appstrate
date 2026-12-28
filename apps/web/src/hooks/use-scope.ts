// SPDX-License-Identifier: Apache-2.0

/** The page's scope, read from its address as the request middleware reads it. */

import { useCallback, useMemo } from "react";
import { useLocation } from "react-router";
import { useStore } from "zustand";
import {
  ALL_SPACES,
  chatRest,
  isSheetAddress,
  orgPath,
  packageRest,
  readAddress,
  sheetRest,
  studioPath,
  type Address,
  type OrgRest,
  type SheetTab,
  type StudioRest,
  type StudioScope,
  type StudioSpace,
} from "../lib/addresses";
import { orgSlugStore } from "../lib/request-scope";
import { rememberedStudioScope } from "../lib/space-lists";
import { useReadSpace } from "./read-space-context";
import { useSpaces } from "./use-spaces";
import { authStore } from "../stores/auth-store";
import { lastScopeOf, scopeMemoryStore } from "../stores/scope-memory-store";

export function useAddress(): Address {
  const { pathname } = useLocation();
  return useMemo(() => readAddress(pathname), [pathname]);
}

export function useOrgSlug(): string | null {
  const address = useAddress();
  return "org" in address ? address.org : null;
}

/** `null` too for an organization the reader is not a member of. */
export function useCurrentOrgId(): string | null {
  const slug = useOrgSlug();
  return useStore(orgSlugStore, (s) => (slug ? (s.ids[slug] ?? null) : null));
}

export function useStudioSpace(): StudioSpace | null {
  const address = useAddress();
  return address.level === "work" ? address.space : null;
}

export function useAllSpaces(): boolean {
  return useStudioSpace() === ALL_SPACES;
}

export function usePackageSheet(): boolean {
  return isSheetAddress(useAddress());
}

/** The `ReadSpaceProvider`'s, on a Work address and on a sheet; else the space a Work address names. */
export function useCurrentSpaceId(): string | null {
  const address = useAddress();
  const readSpace = useReadSpace();
  if (address.level !== "work") return isSheetAddress(address) ? readSpace : null;
  return readSpace ?? (address.space === ALL_SPACES ? null : address.space);
}

/** Outside the Work shell: the last scope while the gate still opens it, else « Tous les espaces ». */
export function useStudioScope(): StudioScope | null {
  const address = useAddress();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const last = useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastScopeOf(s, userId, orgId) : null,
  );
  const { data: spaces, isError } = useSpaces();
  if (address.level === "work") return { org: address.org, space: address.space };
  if (!("org" in address)) return null;
  return { org: address.org, space: rememberedStudioScope(last, spaces, isError) };
}

function outsideOrganization(): never {
  throw new Error("An organization address was built where the address names no organization");
}

/** Throws outside an organization (the Account shell asks `useLastOrgStudioPath`). */
export function useStudioPath(): (rest?: StudioRest, space?: StudioSpace) => string {
  const scope = useStudioScope();
  const org = scope?.org ?? null;
  const current = scope?.space ?? null;
  return useCallback(
    (rest = "dashboard", space) =>
      org && current ? studioPath({ org, space: space ?? current }, rest) : outsideOrganization(),
    [org, current],
  );
}

export function useOrgPath(): (rest: OrgRest) => string {
  const slug = useOrgSlug();
  return useCallback((rest) => (slug ? orgPath(slug, rest) : outsideOrganization()), [slug]);
}

/**
 * The sheet's search parameter that opens « Accès » with a space ticked: « Activer » in a space
 * whose package must first be given access there.
 */
export const ACTIVATE_PARAM = "activate";

export function useSheetPath(): (
  packageId: string,
  options?: { version?: string; tab?: SheetTab; activateIn?: string },
) => string {
  const orgPathOf = useOrgPath();
  return useCallback(
    (packageId, options = {}) => {
      const path = orgPathOf(sheetRest(packageId, options.version));
      const search = options.activateIn
        ? `?${new URLSearchParams({ [ACTIVATE_PARAM]: options.activateIn })}`
        : "";
      return `${path}${search}${options.tab ? `#${options.tab}` : ""}`;
    },
    [orgPathOf],
  );
}

/** Total over any string (a notification's payload): an unknown type reads as an agent. Asks no reach. */
export function usePackageAddress(): (
  type: string,
  packageId: string,
  space?: StudioSpace,
) => string {
  const studio = useStudioPath();
  return useCallback(
    (type, packageId, space) =>
      studio(
        packageRest(type === "integration" || type === "skill" ? type : "agent", packageId),
        space,
      ),
    [studio],
  );
}

export function useChatPath(): (conversationId?: string, space?: StudioSpace) => string {
  const studio = useStudioPath();
  return useCallback((id, space) => studio(chatRest(id), space), [studio]);
}
