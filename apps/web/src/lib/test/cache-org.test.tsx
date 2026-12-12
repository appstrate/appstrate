// SPDX-License-Identifier: Apache-2.0

/**
 * The cache follows the organization the address resolves, however the address changed (the
 * switcher, Back, a link, a typed URL): the first one adopts the cache, another drops every answer
 * the previous one gave — keys carrying no organization included — before its pages read it. The
 * frame around the pages stays mounted (the switcher's open panel with it); only the pages wait.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, useQuery } from "@tanstack/react-query";
import { Route, Routes } from "react-router-dom";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { cacheOrgStore, enterOrg, settleCacheOrg } = await import("../cache-org.ts");
const { scopeMemoryStore } = await import("../../stores/scope-memory-store.ts");
const { orgKeys, PENDING_INVITATIONS_PATH } = await import("../query-keys.ts");
const { learnOrgSlugs, orgSlugStore } = await import("../request-scope.ts");
const { OrgPagesOutlet, OrgScopeGate } = await import("../../components/route-gate.tsx");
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

  it("keeps the queries the shell's chrome built for the new organization before it settled", () => {
    const qc = new QueryClient();
    settleCacheOrg(qc, "org_a");
    seedOrgRows(qc, "org_a");
    // Built in the render that resolved org_b, never asked yet: it holds nothing of org_a.
    const chrome = ["get", "/api/runs", { params: { header: { "X-Org-Id": "org_b" } } }];
    qc.getQueryCache().build(qc, { queryKey: chrome });
    // Answered or asked under org_a: dropped, whatever key it carries.
    qc.setQueryData(["get", "/api/spaces", { params: { header: { "X-Org-Id": "org_b" } } }], []);

    settleCacheOrg(qc, "org_b");

    expect(cachedKeys(qc)).toEqual([chrome]);
  });
});

describe("enterOrg", () => {
  it("settles the cache for the organization and remembers it as the last one opened", () => {
    const qc = new QueryClient();
    settleCacheOrg(qc, "org_a");
    seedOrgRows(qc, "org_a");
    enterOrg(qc, "org_b");
    expect(cachedKeys(qc)).toEqual([]);
    expect(cacheOrgStore.getState().orgId).toBe("org_b");
    expect(scopeMemoryStore.getState().lastOrgId).toBe("org_b");
  });
});

describe("OrgScopeGate and OrgPagesOutlet", () => {
  /** A page reading a key that carries no organization: whatever the cache holds there, it prints. */
  function Page() {
    const { data } = useQuery({ queryKey: ["linked-accounts"], queryFn: () => [], enabled: false });
    return <p>page:{JSON.stringify(data ?? null)}</p>;
  }

  /**
   * `/o/:org` as `app.tsx` mounts it: the gate, a frame whose chrome sits beside its page outlet,
   * a page. Zustand reads its initial snapshot during server rendering: the stores are spied, then
   * restored.
   */
  function gate(url: string, queryClient = new QueryClient()) {
    const spies = [
      spyOn(cacheOrgStore, "getInitialState").mockReturnValue(cacheOrgStore.getState()),
      spyOn(orgSlugStore, "getInitialState").mockReturnValue(orgSlugStore.getState()),
    ];
    queryClient.setQueryData(orgKeys.all, ORGS);
    try {
      return render(
        <Routes>
          <Route
            path="/o/:org"
            element={<OrgScopeGate pending={<p>pending</p>} unknown={<p>unknown</p>} />}
          >
            <Route
              element={
                <>
                  <nav>chrome</nav>
                  <OrgPagesOutlet />
                </>
              }
            >
              <Route path="chat" element={<Page />} />
            </Route>
          </Route>
        </Routes>,
        { queryClient, initialEntries: [url] },
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  it("mounts the pages on the first organization the tab resolves", () => {
    expect(gate("/o/acme/chat")).toBe("<nav>chrome</nav><p>page:null</p>");
  });

  // Back from B to A: the address changed organization, no control was used.
  it("keeps the shell and holds only its pages while the cache holds another organization", () => {
    cacheOrgStore.setState({ orgId: "org_b" });
    expect(gate("/o/acme/chat")).toBe("<nav>chrome</nav>");
  });

  // The gate's layout effect (`enterOrg`, tested above) does not run in a static render: the
  // outlet is shown against the cache before and after it settles.
  it("mounts the pages once the cache is settled for the address's organization, on none of the other's rows", () => {
    const qc = new QueryClient();
    settleCacheOrg(qc, "org_b");
    qc.setQueryData(["linked-accounts"], ["row of org_b"]);
    // Held while the cache is B's…
    expect(gate("/o/acme/chat", qc)).toBe("<nav>chrome</nav>");
    // …until the cache is settled for A, as the gate does in the same commit.
    settleCacheOrg(qc, "org_a");
    expect(gate("/o/acme/chat", qc)).toBe("<nav>chrome</nav><p>page:null</p>");
  });

  it("is the plain outlet outside an organization's address (the Account shell)", () => {
    cacheOrgStore.setState({ orgId: "org_b" });
    const html = render(
      <Routes>
        <Route element={<OrgPagesOutlet />}>
          <Route path="/account" element={<p>account</p>} />
        </Route>
      </Routes>,
      { initialEntries: ["/account"] },
    );
    expect(html).toBe("<p>account</p>");
  });
});
