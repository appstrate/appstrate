// SPDX-License-Identifier: Apache-2.0

/**
 * A role preview survives a reload from the first request on: the boot reads (`main.tsx`) start
 * before the organizations' slugs are learnt, so they cannot lean on the address to name the
 * persona's organization.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/o/acme/settings/roles", origin: "http://localhost" },
});

const { client } = await import("../../api/client.ts");
const { queryClient } = await import("../../lib/query-client.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { addressScopingHeaders } = await import("../../lib/scoping-headers.ts");
const { viewAsStore } = await import("../../stores/view-as-store.ts");
const { primeOrgList } = await import("../use-org.ts");
const { primeSpaceList } = await import("../use-spaces.ts");

const PERSONA = { orgId: "org_a", orgRole: "member" as const, space: null };
viewAsStore.setState({ persona: PERSONA });
afterAll(() => viewAsStore.setState({ persona: null }));

describe("the boot reads under a stored preview", () => {
  it("asks for the organizations as the persona, naming its organization", async () => {
    const get = spyOn(client, "GET").mockResolvedValue({
      data: { object: "list", data: [], hasMore: false },
      response: new Response(),
    });
    try {
      await primeOrgList();
      expect(get).toHaveBeenCalledWith("/api/orgs", {
        params: { header: { "X-View-As": "org_role=member" } },
        headers: { "X-Org-Id": "org_a" },
      });
    } finally {
      get.mockRestore();
    }
  });

  it("sends the spaces listing with the persona: the slugs are learnt before it leaves", async () => {
    orgSlugStore.setState({ ids: {} });
    let sent = null as Record<string, string> | null;
    const prefetch = spyOn(queryClient, "prefetchQuery").mockImplementation(async () => {
      // What the scoping middleware adds to the request at this moment.
      sent = addressScopingHeaders("GET");
    });
    try {
      primeSpaceList(Promise.resolve([{ id: "org_a", slug: "acme" }]));
      await Promise.resolve();
      await Promise.resolve();
      expect(sent).toEqual({ "X-Org-Id": "org_a", "X-View-As": "org_role=member" });
    } finally {
      prefetch.mockRestore();
    }
  });
});
