// SPDX-License-Identifier: Apache-2.0

/**
 * `useFile`: an explicit context names the request's organization and space (the cache keys it
 * apart from the current scope, and the current space's grants do not hold it back); without one,
 * « Tous les espaces » reads the file through the organization's endpoint.
 *
 * No DOM: a probe mounts the hook during a static render, which builds the query in the cache
 * without fetching it.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { $api } = await import("../../api/client.ts");
const { renderInSpace } = await import("../../test/space-context.ts");
const { useFile } = await import("../use-files.ts");
type FileContext = import("../../lib/file-link.ts").FileContext;

function mountedQuery(
  path: string,
  { overview, context }: { overview: boolean; context?: FileContext },
) {
  const queryClient = new QueryClient();
  function Probe() {
    useFile("file_1", context);
    return null;
  }
  renderInSpace(<Probe />, { queryClient, spanning: overview });
  return queryClient.getQueryCache().find({ queryKey: ["get", path], exact: false })!;
}

const keyFor = (header: Record<string, string>) =>
  $api.queryOptions("get", "/api/files/{id}", { params: { path: { id: "file_1" }, header } })
    .queryKey;

// `enabled` is an observer option, absent from the cached query's type.
const enabledOf = (query: { options: unknown }) => (query.options as { enabled?: boolean }).enabled;

describe("useFile with an explicit context", () => {
  const context = { orgId: "org_link", spaceId: "spc_link" };

  it("asks in the link's space and keys the cache on it", () => {
    const query = mountedQuery("/api/files/{id}", { overview: false, context });
    expect(query.queryKey).toEqual(keyFor({ "X-Org-Id": "org_link", "X-Space-Id": "spc_link" }));
  });

  it("is not held back by the current space's grants", () => {
    // No permission set is loaded here: the current space grants nothing.
    expect(enabledOf(mountedQuery("/api/files/{id}", { overview: false, context }))).toBe(true);
    expect(enabledOf(mountedQuery("/api/files/{id}", { overview: false }))).toBe(false);
  });
});

describe("useFile under « Tous les espaces »", () => {
  it("reads the file through the organization's endpoint, and not the space's", () => {
    const org = mountedQuery("/api/orgs/{orgId}/files/{id}", { overview: true });
    expect(org.queryKey).toEqual(
      $api.queryOptions("get", "/api/orgs/{orgId}/files/{id}", {
        params: { path: { orgId: "org_1", id: "file_1" } },
      }).queryKey,
    );
    expect(enabledOf(org)).toBe(true);
    expect(enabledOf(mountedQuery("/api/files/{id}", { overview: true }))).toBe(false);
  });
});
