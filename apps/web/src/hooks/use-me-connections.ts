// SPDX-License-Identifier: Apache-2.0

/** User-scope connection reads and writes: owner-only `/api/me/connections/*` routes, which need no org/space context. */

import { useMemo } from "react";
import { useMutation } from "@tanstack/react-query";
import { $api, client } from "../api/client";
import { connectionCounter } from "../lib/connection-count";
import { useCurrentOrgId } from "./use-scope";
import { personaInit, useViewAsHeaderFor } from "../stores/view-as-store";

/** Read as the persona in a previewed organization, as the reader elsewhere: two keys (`personaInit`). */
export function useMyConnections(enabled = true) {
  const orgId = useCurrentOrgId();
  const init = personaInit(orgId, useViewAsHeaderFor(orgId));
  return $api.useQuery("get", "/api/me/connections", init, { enabled, select: (e) => e.data });
}

/**
 * The caller's own connections of an integration in spaces of the current org: an index row's
 * own (several where the list spans them). `undefined` until the account list answers (or
 * when it fails): a caller must not read that as 0.
 */
export function useConnectionCounts():
  ((sourceId: string, spaceIds: readonly string[]) => number) | undefined {
  const { data: groups } = useMyConnections();
  const orgId = useCurrentOrgId();
  return useMemo(() => (groups ? connectionCounter(groups, orgId) : undefined), [groups, orgId]);
}

/** Fetches only while `connectionId` is set, i.e. while the confirmation is open. */
export function useConnectionDeleteImpact(connectionId: string | undefined) {
  return $api.useQuery(
    "get",
    "/api/me/connections/{connectionId}/delete-impact",
    { params: { path: { connectionId: connectionId ?? "" } } },
    // Never from cache: the user confirms on what this says.
    { gcTime: 0, enabled: !!connectionId },
  );
}

/**
 * Destructive delete (row + cascades): the only deleting endpoint, under `/me/*` so it is never
 * surfaced from an agent context. What it moves (the lists, the schedules naming it, the notices)
 * the change feed re-reads from the commit's announcement (`lib/change-feed.ts`).
 */
export function useDisconnectIntegrationConnection() {
  return useMutation({
    mutationFn: async (vars: { params: { path: { connectionId: string } } }) => {
      await client.DELETE("/api/me/connections/{connectionId}", vars);
    },
  });
}

/** Rename the caller's own connection from the user-scope page. */
export function useRenameMeConnection() {
  return useMutation({
    mutationFn: async ({
      connectionId,
      body,
    }: {
      connectionId: string;
      body: { label: string };
    }) => {
      const { data } = await client.PATCH("/api/me/connections/{connectionId}", {
        params: { path: { connectionId } },
        body,
      });
      return data;
    },
  });
}
