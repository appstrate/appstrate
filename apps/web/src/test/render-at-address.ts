// SPDX-License-Identifier: Apache-2.0

import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { spyOn } from "bun:test";
import { orgSlugStore } from "../lib/request-scope.ts";
import { render } from "./render.tsx";
import { TEST_ORG } from "./space-context.ts";

/**
 * Renders `node` at an address outside the Studio (Organization frame, chat, Account): the slug
 * `acme` resolves to `orgId`, as `useOrg` teaches it at runtime. Zustand reads its initial snapshot
 * during server rendering, so the spy is restored after use.
 */
export function renderAtAddress(
  node: ReactElement,
  {
    path,
    queryClient,
    orgId = TEST_ORG.id,
  }: { path: string; queryClient?: QueryClient; orgId?: string },
): string {
  const slugs = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { [TEST_ORG.slug]: orgId },
  });
  try {
    return render(node, { queryClient, initialEntries: [path] });
  } finally {
    slugs.mockRestore();
  }
}
