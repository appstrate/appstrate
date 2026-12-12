// SPDX-License-Identifier: Apache-2.0

/**
 * The organization the query cache answers for. The address is the source of the organization
 * (`/o/<org>`), and it changes without any control of the app (Back, a link, a typed URL), so the
 * cache follows it here, at the one place the address resolves to an organization
 * (`OrgScopeGate`), rather than in the switcher.
 */

import type { QueryClient } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import { removeOrgScopedQueries } from "./query-keys";

/** The last organization an address resolved; `null` until the first one does. */
export const cacheOrgStore = createStore<{ orgId: string | null }>()(() => ({ orgId: null }));

/** Whether the cache still holds another organization's answers than `orgId`'s. */
export function cacheHoldsOtherOrg(cached: string | null, orgId: string): boolean {
  return cached !== null && cached !== orgId;
}

/**
 * Makes the cache `orgId`'s. The first organization the tab resolves adopts the cache as it is;
 * another drops every answer the previous one gave (`removeOrgScopedQueries`), keys carrying no
 * organization included. Leaving for the Account frame and coming back resolves nothing new.
 */
export function settleCacheOrg(qc: QueryClient, orgId: string): void {
  if (cacheHoldsOtherOrg(cacheOrgStore.getState().orgId, orgId)) removeOrgScopedQueries(qc);
  cacheOrgStore.setState({ orgId });
}
