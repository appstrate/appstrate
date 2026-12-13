// SPDX-License-Identifier: Apache-2.0

/**
 * The address is the only source of a request's scope. A request a page builds names its space
 * itself; the middleware's default (`buildScopingHeaders`) names only the space a Studio address
 * names, so a write from « Tous les espaces » or a package sheet that names none sends none, and
 * the server refuses it rather than the client guessing.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

const location = { pathname: "/o/acme/s/spc_1/agents" };
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] }, location });

const { learnOrgSlugs } = await import("../request-scope.ts");
const { buildScopingHeaders, scopeHeader } = await import("../scoping-headers.ts");
const { runAgentRequest } = await import("../run-launch.ts");
const { client } = await import("../../api/client.ts");

beforeEach(() => {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
});

describe("the middleware's default scope", () => {
  it("names the space a Studio address names", () => {
    location.pathname = "/o/acme/s/spc_1/agents";
    expect(buildScopingHeaders()).toEqual({ "X-Org-Id": "org_1", "X-Space-Id": "spc_1" });
  });

  it("names none under « Tous les espaces » or on a package sheet", () => {
    for (const pathname of ["/o/acme/s/all/agents", "/o/acme/packages/@acme/reporter"]) {
      location.pathname = pathname;
      expect(buildScopingHeaders()).toEqual({ "X-Org-Id": "org_1" });
    }
  });
});

describe("scopeHeader", () => {
  it("names what it is given, and leaves the rest to the middleware", () => {
    expect(scopeHeader({ spaceId: "spc_b" })).toEqual({
      "X-Org-Id": undefined,
      "X-Space-Id": "spc_b",
    });
    expect(scopeHeader({ orgId: "org_1", spaceId: null })).toEqual({
      "X-Org-Id": "org_1",
      "X-Space-Id": undefined,
    });
  });
});

describe("a typed-client request naming its space in `params.header`", () => {
  /** The request the typed client sends for `init` (its middleware included), caught before the network. */
  async function sentFor(header: ReturnType<typeof scopeHeader>): Promise<Request> {
    let sent: Request | undefined;
    await client.PUT("/api/runs/{id}/read", {
      params: { path: { id: "run_1" }, header },
      baseUrl: "http://localhost",
      fetch: async (request: Request) => {
        sent = request;
        return Response.json({});
      },
    });
    return sent!;
  }

  it("leaves with that space over the address's, and the address's org", async () => {
    location.pathname = "/o/acme/s/spc_1/agents";
    const sent = await sentFor(scopeHeader({ spaceId: "spc_2" }));
    expect(sent.headers.get("X-Space-Id")).toBe("spc_2");
    expect(sent.headers.get("X-Org-Id")).toBe("org_1");
  });

  it("leaves with the address's space when it names none", async () => {
    location.pathname = "/o/acme/s/spc_1/agents";
    expect((await sentFor(scopeHeader({ spaceId: null }))).headers.get("X-Space-Id")).toBe("spc_1");
  });
});

describe("runAgentRequest", () => {
  it("names the space the launch was made in", () => {
    expect(runAgentRequest("@acme/reporter", { version: "draft" }, "spc_b")).toEqual({
      params: {
        path: { scope: "@acme", name: "reporter" },
        query: { version: "draft" },
        header: { "X-Org-Id": undefined, "X-Space-Id": "spc_b" },
      },
      body: {},
    });
  });

  it("names none when the launch knows no space", () => {
    expect(runAgentRequest("@acme/reporter", {}, null).params.header["X-Space-Id"]).toBeUndefined();
  });
});
