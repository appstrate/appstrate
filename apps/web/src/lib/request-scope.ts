// SPDX-License-Identifier: Apache-2.0

/**
 * The scope a request carries by default, read from the address alone, never from storage: two
 * tabs on two organizations each send their own.
 */

import { createStore } from "zustand/vanilla";
import { readAddress } from "./addresses";
import { ALL_SPACES } from "@appstrate/core/dashboard-addresses";

/** Slug → id of the reader's organizations (`useOrg`); a missing slug answers not-found. */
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

export function currentRequestScope(): RequestScope {
  if (typeof window === "undefined") return NONE;
  return scopeOfAddress(window.location.pathname);
}
