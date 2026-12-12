// SPDX-License-Identifier: Apache-2.0

/**
 * The organization the query cache answers for. The address is the source of the organization
 * (`/o/<org>`), and it changes without any control of the app (Back, a link, a typed URL), so the
 * cache follows it here, at the one place the address resolves to an organization
 * (`OrgScopeGate`), rather than in the switcher.
 */

import type { Query, QueryClient } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import { rememberOrg } from "../stores/scope-memory-store";
import { removeOrgScopedQueries } from "./query-keys";

/** The last organization an address resolved; `null` until the first one does. */
export const cacheOrgStore = createStore<{ orgId: string | null }>()(() => ({ orgId: null }));

/** Whether the cache still holds another organization's answers than `orgId`'s. */
export function cacheHoldsOtherOrg(cached: string | null, orgId: string): boolean {
  return cached !== null && cached !== orgId;
}

/**
 * Whether `query` holds an answer, or awaits one. One that does neither was never asked: the frame
 * stays mounted across the change and its chrome builds the new organization's queries in the very
 * render that resolves it, before the cache settles; such a query holds nothing of the previous
 * organization, and dropping it would leave the chrome observing a query the cache no longer has.
 */
function answered(query: Query): boolean {
  const { dataUpdatedAt, errorUpdatedAt, fetchStatus } = query.state;
  return dataUpdatedAt > 0 || errorUpdatedAt > 0 || fetchStatus !== "idle";
}

/**
 * Makes the cache `orgId`'s. The first organization the tab resolves adopts the cache as it is;
 * another drops every answer the previous one gave (`removeOrgScopedQueries`), keys carrying no
 * organization included, and keeps the queries not yet asked (`answered`). Leaving for the Account
 * frame and coming back resolves nothing new.
 */
export function settleCacheOrg(qc: QueryClient, orgId: string): void {
  if (cacheHoldsOtherOrg(cacheOrgStore.getState().orgId, orgId)) {
    removeOrgScopedQueries(qc, answered);
  }
  cacheOrgStore.setState({ orgId });
}

/**
 * What an address resolving `orgId` does (`OrgScopeGate`, before paint): the cache becomes the
 * organization's (`settleCacheOrg`), and it is the organization `/` returns to (`rememberOrg`).
 */
export function enterOrg(qc: QueryClient, orgId: string): void {
  settleCacheOrg(qc, orgId);
  rememberOrg(orgId);
}
