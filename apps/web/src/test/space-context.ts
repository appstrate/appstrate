// SPDX-License-Identifier: Apache-2.0

import { createElement, type ReactElement } from "react";
import { ReadSpaceProvider } from "../hooks/read-space.tsx";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { render } from "./render.tsx";
import { spyOn } from "bun:test";
import { ALL_SPACES, studioPath, type StudioRest } from "../lib/addresses.ts";
import { orgSlugStore } from "../lib/request-scope.ts";
import type { RouteHandle } from "../hooks/use-route-handle.ts";
import { authStore } from "../stores/auth-store.ts";
import { readSpaceStore } from "../stores/read-space-store.ts";

/** The organization every fixture belongs to (`memberSpaceClient`). */
export const TEST_ORG = { id: "org_1", slug: "acme" } as const;

/**
 * Renders `node` at a Studio address of the test organization: `/o/acme/s/<space>/<rest>`, the
 * space being `all` when `spanning` (« Tous les espaces »), else `spaceId`. Under `all`, `spaceId`
 * is the space the enclosing page reads in (`ReadSpaceProvider`, as a package's or a resource's page
 * names it) unless `readSpace: false` (a list or a shell widget, which reads in none).
 * Zustand reads its initial snapshots during server rendering; the spies are restored after use.
 */
export function renderInSpace(
  node: ReactElement,
  {
    spanning,
    queryClient,
    rest = "dashboard",
    search = "",
    readFallback,
    orgId = TEST_ORG.id,
    spaceId = "spc_a",
    userId = "u_1",
    readSpace = true,
    handle,
  }: {
    queryClient: QueryClient;
    /** What follows the space segment. */
    rest?: StudioRest;
    search?: string;
    /** The space a package's page at `pathname` fell back to (`readSpaceStore`); none by default. */
    readFallback?: { pathname: string; spaceId: string };
    /** At `/s/all` rather than at the space's own address. */
    spanning: boolean;
    orgId?: string;
    spaceId?: string | null;
    userId?: string;
    /** Under `all`, whether `node` sits in a page naming `spaceId` as its read space. */
    readSpace?: boolean;
    /** What the route tree declares at the address (`render`). */
    handle?: RouteHandle;
  },
) {
  const space = spanning || !spaceId ? ALL_SPACES : (spaceId as `spc_${string}`);
  const mocks = [
    spyOn(orgSlugStore, "getInitialState").mockReturnValue({ ids: { [TEST_ORG.slug]: orgId } }),
    spyOn(authStore, "getInitialState").mockReturnValue({
      ...authStore.getInitialState(),
      user: { id: userId, email: "u@example.test", emailVerified: true },
    }),
    spyOn(readSpaceStore, "getInitialState").mockReturnValue({
      ...readSpaceStore.getInitialState(),
      ...readFallback,
    }),
  ];
  try {
    const tree =
      spanning && readSpace && spaceId
        ? createElement(ReadSpaceProvider, { spaceId, children: node })
        : node;
    return render(tree, {
      queryClient,
      initialEntries: [`${studioPath({ org: TEST_ORG.slug, space }, rest)}${search}`],
      handle,
    });
  } finally {
    for (const mock of mocks) mock.mockRestore();
  }
}

const NAMES: Record<string, string> = { spc_a: "Atelier", spc_b: "Studio", spc_c: "Coffre" };

/** Every preset opens the Studio, so a fixture space does too unless `studio: false` (a chat-only role). */
export const testSpace = (
  id: string,
  permissions: string[],
  name = NAMES[id] ?? id,
  {
    studio = true,
    personal = false,
    role = null,
  }: {
    studio?: boolean;
    personal?: boolean;
    role?: { preset_role: string; name: string } | null;
  } = {},
) => ({
  id,
  object: "space",
  orgId: "org_1",
  access: "member",
  permissions,
  shows_studio: studio,
  personal,
  isDefault: id === "spc_a",
  name,
  icon: null,
  color: null,
  role,
});

/** Seed the member's organization and its space list for views that read both. */
export function memberSpaceClient(spaces: readonly unknown[]) {
  const qc = new QueryClient();
  qc.setQueryData(
    ["orgs"],
    [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: [] }],
  );
  qc.setQueryData(["get", "/api/spaces", { params: { header: { "X-Org-Id": "org_1" } } }], {
    object: "list",
    hasMore: false,
    data: spaces,
  });
  return qc;
}

/** A read that failed: `data` kept when the cache held some (a refetch that failed). */
export function failRead(queryClient: QueryClient, queryKey: QueryKey, data?: unknown) {
  if (data !== undefined) queryClient.setQueryData(queryKey, data);
  const query = queryClient.getQueryCache().build(queryClient, { queryKey });
  query.setState({ ...query.state, status: "error", error: new Error("boom") });
}
