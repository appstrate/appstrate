// SPDX-License-Identifier: Apache-2.0

/**
 * The scope a request carries by default, read from the address alone (spec §5.3): the organization
 * the address names and, in a Work address naming a space (the Studio's, the chat's), that space.
 * Never from storage nor from any in-memory target: two tabs on two organizations each send their
 * own, and a request never lands in a space its address and its call site do not name.
 *
 * Under « Tous les espaces » and on a package sheet a request carries no `X-Space-Id` by default,
 * read or write: one that needs a space names it at its call site (the space the page reads in, the
 * one an action acts in, a row's), and one that forgets it is refused by the server. The rest of
 * the Organization shell sends the organization only, the Account shell nothing.
 */

import { createStore } from "zustand/vanilla";
import { ALL_SPACES, readAddress } from "./addresses";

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

/** The scope `pathname` names. */
export function scopeOfAddress(
  pathname: string,
  resolveOrg: (slug: string) => string | null = (slug) => orgSlugStore.getState().ids[slug] ?? null,
): RequestScope {
  const address = readAddress(pathname);
  if (address.level === "account" || address.level === "instance") return NONE;
  const orgId = resolveOrg(address.org);
  if (!orgId) return NONE;
  const spaceId = address.level === "work" && address.space !== ALL_SPACES ? address.space : null;
  return { orgId, spaceId };
}

/** The scope of the address this tab shows: what the middleware sends. */
export function currentRequestScope(): RequestScope {
  if (typeof window === "undefined") return NONE;
  return scopeOfAddress(window.location.pathname);
}
