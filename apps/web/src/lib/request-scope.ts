// SPDX-License-Identifier: Apache-2.0

/**
 * The scope a request carries by default, read from the address alone (spec §5.3): the organization
 * the address names and, in a Studio address naming a space, that space. Never from storage: two
 * tabs on two organizations each send their own.
 *
 * Under « Tous les espaces » a READ carries no `X-Space-Id`: a read that needs a space names it at
 * its call site (the package page's space, a resource's own space, a row's space), so what a page
 * shows never depends on a remembered space, and a read that forgets it is refused by the server.
 * Only two things use the tab's in-memory « acting space » (`scope-memory-store`):
 * - a WRITE under « Tous les espaces »: the transient target `actInSpace` just chose for the action
 *   it runs (none until it has);
 * - the chat, reads and writes alike: its selector's space, where a new conversation opens and what
 *   its list narrows to.
 * A package sheet acts across spaces as « Tous les espaces » does: its reads name their space at the
 * call site, its writes take the acting space. The rest of the Organization frame sends the
 * organization only, the Account frame nothing.
 */

import { createStore } from "zustand/vanilla";
import { ALL_SPACES, isSheetAddress, readAddress } from "./addresses";
import { actingSpaceOf } from "../stores/scope-memory-store";

/**
 * Slug → id of the organizations the reader belongs to, learned with their list (`useOrg`). A slug
 * missing here is an organization the reader cannot open: the address answers not-found.
 */
export const orgSlugStore = createStore<{ ids: Readonly<Record<string, string>> }>()(() => ({
  ids: {},
}));

export function learnOrgSlugs(orgs: readonly { id: string; slug: string }[]): void {
  orgSlugStore.setState({ ids: Object.fromEntries(orgs.map((org) => [org.slug, org.id])) });
}

export interface RequestScope {
  orgId: string | null;
  spaceId: string | null;
}

const NONE: RequestScope = { orgId: null, spaceId: null };

/** What a request does: a read never takes the acting space under « Tous les espaces ». */
export type RequestIntent = "read" | "write";

/** The intent of an HTTP method: anything but `GET` / `HEAD` writes. */
export function intentOf(method: string): RequestIntent {
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

/** The scope `pathname` names for a request of `intent`; `acting` resolves the acting space. */
export function scopeOfAddress(
  pathname: string,
  intent: RequestIntent = "read",
  resolveOrg: (slug: string) => string | null = (slug) => orgSlugStore.getState().ids[slug] ?? null,
  acting: (orgId: string) => string | null = actingSpaceOf,
): RequestScope {
  const address = readAddress(pathname);
  if (address.frame === "account" || address.frame === "other") return NONE;
  const orgId = resolveOrg(address.org);
  if (!orgId) return NONE;
  if (address.frame === "organization") {
    return { orgId, spaceId: isSheetAddress(address) && intent === "write" ? acting(orgId) : null };
  }
  if (address.frame === "studio" && address.space !== ALL_SPACES) {
    return { orgId, spaceId: address.space };
  }
  if (address.frame === "chat" || intent === "write") return { orgId, spaceId: acting(orgId) };
  return { orgId, spaceId: null };
}

/** The scope of the address this tab shows for a request of `intent`: what the middleware sends. */
export function currentRequestScope(intent: RequestIntent = "read"): RequestScope {
  if (typeof window === "undefined") return NONE;
  return scopeOfAddress(window.location.pathname, intent);
}
