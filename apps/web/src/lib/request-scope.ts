// SPDX-License-Identifier: Apache-2.0

/**
 * The scope a request carries, read from the address alone (spec §5.3): the organization the
 * address names and, in the Studio, its space. Never from storage: two tabs on two organizations
 * each send their own.
 *
 * One exception, kept in memory per tab and per organization: where a Work address names no space
 * (« Tous les espaces », the chat), the page still acts in one — its package pages read through
 * space endpoints and its actions run somewhere. That space is the « acting space »
 * (`scope-memory-store`), moved only by an explicit act (`actInSpace`). The Organization and Account
 * frames send no space.
 */

import { createStore } from "zustand/vanilla";
import { ALL_SPACES, readAddress } from "./addresses";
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

export function orgIdOfSlug(slug: string): string | null {
  return orgSlugStore.getState().ids[slug] ?? null;
}

export interface RequestScope {
  orgId: string | null;
  spaceId: string | null;
}

const NONE: RequestScope = { orgId: null, spaceId: null };

/** The scope `pathname` names; `acting` resolves the space of a Work address that names none. */
export function scopeOfAddress(
  pathname: string,
  resolveOrg: (slug: string) => string | null = orgIdOfSlug,
  acting: (orgId: string) => string | null = actingSpaceOf,
): RequestScope {
  const address = readAddress(pathname);
  if (address.frame === "account" || address.frame === "other") return NONE;
  const orgId = resolveOrg(address.org);
  if (!orgId) return NONE;
  if (address.frame === "organization") return { orgId, spaceId: null };
  if (address.frame === "studio" && address.space !== ALL_SPACES) {
    return { orgId, spaceId: address.space };
  }
  return { orgId, spaceId: acting(orgId) };
}

/** The scope of the address this tab shows: what the request middleware sends. */
export function currentRequestScope(): RequestScope {
  if (typeof window === "undefined") return NONE;
  return scopeOfAddress(window.location.pathname);
}
