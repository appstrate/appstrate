// SPDX-License-Identifier: Apache-2.0

import { createElement, type ReactElement } from "react";
import { ReadSpaceProvider } from "../hooks/read-space.tsx";
import { QueryClient } from "@tanstack/react-query";
import { render } from "./render.tsx";
import { spyOn } from "bun:test";
import { ALL_SPACES, studioPath, type StudioRest } from "../lib/addresses.ts";
import { orgSlugStore } from "../lib/request-scope.ts";
import { authStore } from "../stores/auth-store.ts";
import { pageSpaceStore } from "../stores/page-space-store.ts";
import { scopeMemoryStore } from "../stores/scope-memory-store.ts";

/** The organization every fixture belongs to (`memberSpaceClient`). */
export const TEST_ORG = { id: "org_1", slug: "acme" } as const;

/**
 * Renders `node` at a Studio address of the test organization: `/o/acme/s/<space>/<rest>`, the
 * space being `all` when `overview`, else `spaceId`. Under `all`, `spaceId` is the space the
 * enclosing page reads in (`ReadSpaceProvider`, as a package's or a resource's page names it) unless
 * `readSpace: false` (a list or a shell widget, which reads in none), and the acting space (the
 * chat's target, an action's transient target).
 * Zustand reads its initial snapshots during server rendering; the spies are restored after use.
 */
export function renderInSpace(
  node: ReactElement,
  {
    overview,
    queryClient,
    rest = "dashboard",
    search = "",
    pageSpace,
    orgId = TEST_ORG.id,
    spaceId = "spc_a",
    userId = "u_1",
    readSpace = true,
  }: {
    queryClient: QueryClient;
    /** What follows the space segment. */
    rest?: StudioRest;
    search?: string;
    /** The space picked on the page at `pathname` (`usePageSpace`); none by default. */
    pageSpace?: { pathname: string; spaceId: string };
    overview: boolean;
    orgId?: string;
    spaceId?: string | null;
    userId?: string;
    /** Under `all`, whether `node` sits in a page naming `spaceId` as its read space. */
    readSpace?: boolean;
  },
) {
  const space = overview || !spaceId ? ALL_SPACES : (spaceId as `spc_${string}`);
  const mocks = [
    spyOn(orgSlugStore, "getInitialState").mockReturnValue({ ids: { [TEST_ORG.slug]: orgId } }),
    spyOn(scopeMemoryStore, "getInitialState").mockReturnValue({
      ...scopeMemoryStore.getInitialState(),
      acting: spaceId ? { [orgId]: spaceId } : {},
    }),
    spyOn(authStore, "getInitialState").mockReturnValue({
      ...authStore.getInitialState(),
      user: { id: userId, email: "u@example.test", emailVerified: true },
    }),
    spyOn(pageSpaceStore, "getInitialState").mockReturnValue({
      ...pageSpaceStore.getInitialState(),
      ...pageSpace,
    }),
  ];
  try {
    const tree =
      overview && readSpace && spaceId
        ? createElement(ReadSpaceProvider, { spaceId, children: node })
        : node;
    return render(tree, {
      queryClient,
      initialEntries: [`${studioPath({ org: TEST_ORG.slug, space }, rest)}${search}`],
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
  { studio = true }: { studio?: boolean } = {},
) => ({
  id,
  object: "space",
  orgId: "org_1",
  access: "member",
  permissions,
  shows_studio: studio,
  personal: false,
  isDefault: id === "spc_a",
  name,
  icon: null,
  color: null,
  role: null,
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
