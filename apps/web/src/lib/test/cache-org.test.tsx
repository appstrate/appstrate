// SPDX-License-Identifier: Apache-2.0

/**
 * The cache follows the organization the address resolves, however the address changed (the
 * switcher, Back, a link, a typed URL): the first one adopts the cache, another drops every answer
 * the previous one gave — keys carrying no organization included — before its pages read it.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router-dom";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { cacheOrgStore, settleCacheOrg } = await import("../cache-org.ts");
const { orgKeys, PENDING_INVITATIONS_PATH } = await import("../query-keys.ts");
const { learnOrgSlugs, orgSlugStore } = await import("../request-scope.ts");
const { OrgScopeGate } = await import("../../components/route-gate.tsx");
const { render } = await import("../../test/render.tsx");
const { orgSessionsQueryKey } = await import("@appstrate/module-chat/unread");

const ORGS = [
  { id: "org_a", slug: "acme", name: "Acme" },
  { id: "org_b", slug: "beta", name: "Beta" },
];

/** What an organization's pages leave in the cache, the keys carrying no organization among them. */
function seedOrgRows(qc: QueryClient, orgId: string) {
  qc.setQueryData([...orgSessionsQueryKey(orgId), null], { pages: [], pageParams: [] });
  qc.setQueryData(["get", "/api/runs", { params: { header: { "X-Org-Id": orgId } } }], []);
  qc.setQueryData(["get", "/api/me/connections", {}], { data: [] });
  qc.setQueryData(["linked-accounts"], []);
  qc.setQueryData(["run", orgId, "spc_1", "run_1"], {});
}

function cachedKeys(qc: QueryClient) {
  return qc
    .getQueryCache()
    .getAll()
    .map((q) => q.queryKey);
}

beforeEach(() => {
  cacheOrgStore.setState({ orgId: null });
  learnOrgSlugs(ORGS);
});

describe("settleCacheOrg", () => {
  it("adopts the cache on the first organization, and keeps it on the same one", () => {
    const qc = new QueryClient();
    seedOrgRows(qc, "org_a");
    const before = cachedKeys(qc).length;
    settleCacheOrg(qc, "org_a");
    expect(cacheOrgStore.getState().orgId).toBe("org_a");
    settleCacheOrg(qc, "org_a");
    expect(cachedKeys(qc)).toHaveLength(before);
  });

  it("leaves no answer of the previous organization when another one resolves", () => {
    const qc = new QueryClient();
    qc.setQueryData(orgKeys.all, ORGS);
    qc.setQueryData(["get", PENDING_INVITATIONS_PATH, {}], { data: [] });
    settleCacheOrg(qc, "org_a");
    seedOrgRows(qc, "org_a");

    settleCacheOrg(qc, "org_b");

    // Only what no organization answers survives: the list the gate blocks on, the invitations.
    expect(cachedKeys(qc)).toEqual([orgKeys.all, ["get", PENDING_INVITATIONS_PATH, {}]]);
    expect(cacheOrgStore.getState().orgId).toBe("org_b");
  });
});

describe("OrgScopeGate", () => {
  /** Zustand reads its initial snapshot during server rendering: the stores are spied, then restored. */
  function gate(url: string, cachedOrg: string | null) {
    const spies = [
      spyOn(cacheOrgStore, "getInitialState").mockReturnValue({ orgId: cachedOrg }),
      spyOn(orgSlugStore, "getInitialState").mockReturnValue(orgSlugStore.getState()),
    ];
    const queryClient = new QueryClient();
    queryClient.setQueryData(orgKeys.all, ORGS);
    try {
      return render(
        <Routes>
          <Route path="/o/:org" element={<OrgScopeGate pending={<p>pending</p>} />}>
            <Route path="chat" element={<p>page</p>} />
          </Route>
        </Routes>,
        { queryClient, initialEntries: [url] },
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  it("mounts the pages on the first organization the tab resolves", () => {
    expect(gate("/o/acme/chat", null)).toBe("<p>page</p>");
  });

  // Back from B to A: the address changed organization, no control was used.
  it("holds the pages while the cache still holds another organization's answers", () => {
    expect(gate("/o/acme/chat", "org_b")).toBe("<p>pending</p>");
  });

  it("mounts them once the cache is the address's organization's", () => {
    expect(gate("/o/acme/chat", "org_a")).toBe("<p>page</p>");
  });
});
