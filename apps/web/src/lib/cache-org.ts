// SPDX-License-Identifier: Apache-2.0

/**
 * The organization the query cache answers for. The address changes outside the app's control
 * (Back, a link), so the cache follows it where the address resolves (`OrgScopeGate`), not in the
 * switcher.
 */

import type { Query, QueryClient } from "@tanstack/react-query";
import { createStore } from "zustand/vanilla";
import { rememberOrg } from "../stores/scope-memory-store";
import { removeOrgScopedQueries } from "./query-keys";

export const cacheOrgStore = createStore<{ orgId: string | null }>()(() => ({ orgId: null }));

export function cacheHoldsOtherOrg(cached: string | null, orgId: string | null): boolean {
  return cached !== null && cached !== orgId;
}

/** Left for another one or with the session. The first one settles in: what is there is its own. */
export function onOrgLeft(forget: () => void): void {
  cacheOrgStore.subscribe(({ orgId }, left) => {
    if (cacheHoldsOtherOrg(left.orgId, orgId)) forget();
  });
}

/**
 * A query never asked was built by the chrome for the new organization in the render resolving
 * it: dropping it would leave the chrome observing a query the cache no longer has.
 */
function answered(query: Query): boolean {
  const { dataUpdatedAt, errorUpdatedAt, fetchStatus } = query.state;
  return dataUpdatedAt > 0 || errorUpdatedAt > 0 || fetchStatus !== "idle";
}

/** Another organization drops every answer of the previous one, keys naming none included. */
export function settleCacheOrg(qc: QueryClient, orgId: string): void {
  if (cacheHoldsOtherOrg(cacheOrgStore.getState().orgId, orgId)) {
    removeOrgScopedQueries(qc, answered);
  }
  cacheOrgStore.setState({ orgId });
}

export function enterOrg(qc: QueryClient, orgId: string): void {
  settleCacheOrg(qc, orgId);
  rememberOrg(orgId);
}
