// SPDX-License-Identifier: Apache-2.0

import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { spyOn } from "bun:test";
import { orgSlugStore } from "../lib/request-scope.ts";
import type { RouteHandle } from "../hooks/use-route-handle.ts";
import { render } from "./render.tsx";
import { TEST_ORG } from "./space-context.ts";

/**
 * Renders `node` at an address outside the Work shell (Organization shell, Account): the slug
 * `acme` resolves to `orgId`, as `useOrg` teaches it at runtime. Zustand reads its initial snapshot
 * during server rendering, so the spy is restored after use.
 */
export function renderAtAddress(
  node: ReactElement,
  {
    path,
    queryClient,
    orgId = TEST_ORG.id,
    handle,
  }: { path: string; queryClient?: QueryClient; orgId?: string; handle?: RouteHandle },
): string {
  const slugs = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { [TEST_ORG.slug]: orgId },
  });
  try {
    return render(node, { queryClient, initialEntries: [path], handle });
  } finally {
    slugs.mockRestore();
  }
}
