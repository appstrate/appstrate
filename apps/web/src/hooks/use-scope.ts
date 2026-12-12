// SPDX-License-Identifier: Apache-2.0

/**
 * The scope of the page, read from its address (spec §5.3): the organization `/o/<org>` names and,
 * in the Work frame (the Studio and the chat), the space `/s/<space>` names. The request middleware reads the same address
 * (`lib/request-scope.ts`), so a page and its requests never disagree.
 */

import { useCallback, useMemo } from "react";
import { useLocation } from "react-router-dom";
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
import { useReadSpace } from "./read-space-context";
import { authStore } from "../stores/auth-store";
import { lastScopeOf, scopeMemoryStore } from "../stores/scope-memory-store";

export function useAddress(): Address {
  const { pathname } = useLocation();
  return useMemo(() => readAddress(pathname), [pathname]);
}

/** The slug the address names, `null` in the Account frame and outside the app's frames. */
export function useOrgSlug(): string | null {
  const address = useAddress();
  return "org" in address ? address.org : null;
}

/** The id of the organization the address names; `null` when none, or one the reader is not a member of. */
export function useCurrentOrgId(): string | null {
  const slug = useOrgSlug();
  return useStore(orgSlugStore, (s) => (slug ? (s.ids[slug] ?? null) : null));
}

/** The Studio's space segment; `null` outside the Studio. */
export function useStudioSpace(): StudioSpace | null {
  const address = useAddress();
  return address.frame === "studio" ? address.space : null;
}

/** Whether the address is « Tous les espaces ». */
export function useAllSpaces(): boolean {
  return useStudioSpace() === ALL_SPACES;
}

/** Whether the address is a package sheet, the Organization page that acts across spaces. */
export function usePackageSheet(): boolean {
  return isSheetAddress(useAddress());
}

/**
 * The space the page reads in: the one the Work address names (the Studio's, the chat's); under
 * « Tous les espaces » and on a package sheet the one the enclosing page names
 * (`ReadSpaceProvider`: a package's, a resource's), else none. `null` elsewhere in the
 * Organization frame and in the Account frame.
 */
export function useCurrentSpaceId(): string | null {
  const address = useAddress();
  const readSpace = useReadSpace();
  if (address.frame === "studio") return address.space !== ALL_SPACES ? address.space : readSpace;
  return isSheetAddress(address) ? readSpace : null;
}

/**
 * The Work scope links of this page build on: the address's in the Work frame; elsewhere in the
 * organization (the Organization frame) the reader's last Work scope there, `all` by default.
 * `null` outside an organization.
 */
export function useStudioScope(): StudioScope | null {
  const address = useAddress();
  const orgId = useCurrentOrgId();
  const userId = useStore(authStore, (s) => s.user?.id);
  const last = useStore(scopeMemoryStore, (s) =>
    userId && orgId ? lastScopeOf(s, userId, orgId) : null,
  );
  if (address.frame === "studio") return { org: address.org, space: address.space };
  if (!("org" in address)) return null;
  return { org: address.org, space: last ?? ALL_SPACES };
}

/** Builds Studio addresses in this page's scope (`useStudioScope`); `space` overrides its segment. */
export function useStudioPath(): (rest?: StudioRest, space?: StudioSpace) => string {
  const scope = useStudioScope();
  const org = scope?.org ?? null;
  const current = scope?.space ?? null;
  return useCallback(
    (rest = "dashboard", space) =>
      org && current ? studioPath({ org, space: space ?? current }, rest) : "/",
    [org, current],
  );
}

/** Builds Organization-frame addresses of this page's organization. */
export function useOrgPath(): (rest: OrgRest) => string {
  const slug = useOrgSlug();
  return useCallback((rest) => (slug ? orgPath(slug, rest) : "/"), [slug]);
}

/**
 * A package sheet's address in this page's organization: the package, or one of its published
 * versions, opened on `tab` (its hash).
 */
export function useSheetPath(): (
  packageId: string,
  options?: { version?: string; tab?: SheetTab },
) => string {
  const orgPathOf = useOrgPath();
  return useCallback(
    (packageId, options = {}) => {
      const path = orgPathOf(sheetRest(packageId, options.version));
      return options.tab ? `${path}#${options.tab}` : path;
    },
    [orgPathOf],
  );
}

/**
 * A package's page: an agent's or an integration's Studio page in this page's Studio scope (what
 * it does there), a skill's sheet (a skill has no Studio page). Total over any string (a
 * notification's jsonb payload type): an unknown type reads as an agent. Asks no reach: only
 * navigation to a package the reader has just created uses it, which the library the sheet's
 * verdict reads lists once it refetches. A link asks `usePackagePagePath` (`use-sheet-opens.ts`).
 */
export function usePackageAddress(): (type: string, packageId: string) => string {
  const studio = useStudioPath();
  const sheet = useSheetPath();
  return useCallback(
    (type, packageId) =>
      type === "skill"
        ? sheet(packageId)
        : studio(packageRest(type === "integration" ? "integration" : "agent", packageId)),
    [studio, sheet],
  );
}

/** The chat's address in this page's scope (`useStudioScope`); `space` overrides its segment. */
export function useChatPath(): (conversationId?: string, space?: StudioSpace) => string {
  const studio = useStudioPath();
  return useCallback((id, space) => studio(chatRest(id), space), [studio]);
}
