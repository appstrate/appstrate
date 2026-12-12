// SPDX-License-Identifier: Apache-2.0

/**
 * The address is the only source of a request's scope. A request a page builds names its space
 * itself; the middleware's default (`buildScopingHeaders`) names only the space a Studio address
 * names, so a write from « Tous les espaces » or a package sheet that names none sends none, and
 * the server refuses it rather than the client guessing.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { UseMutationResult } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

const location = { pathname: "/o/acme/s/spc_1/agents" };
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] }, location });

const { learnOrgSlugs } = await import("../request-scope.ts");
const { buildScopingHeaders, mutationInSpace, withSpaceHeader } =
  await import("../scoping-headers.ts");
const { runAgentRequest } = await import("../run-launch.ts");

beforeEach(() => {
  learnOrgSlugs([{ id: "org_1", slug: "acme" }]);
});

describe("the middleware's default scope", () => {
  it("names the space a Studio address names", () => {
    location.pathname = "/o/acme/s/spc_1/agents";
    expect(buildScopingHeaders(false)).toEqual({ "X-Org-Id": "org_1", "X-Space-Id": "spc_1" });
  });

  it("names none under « Tous les espaces » or on a package sheet", () => {
    for (const pathname of ["/o/acme/s/all/agents", "/o/acme/packages/@acme/reporter"]) {
      location.pathname = pathname;
      expect(buildScopingHeaders(false)).toEqual({ "X-Org-Id": "org_1" });
    }
  });

  it("takes the space a caller names over the address's, and none when it names none", () => {
    location.pathname = "/o/acme/s/spc_1/agents";
    expect(buildScopingHeaders(false, "spc_2")["X-Space-Id"]).toBe("spc_2");
    expect(buildScopingHeaders(false, null)["X-Space-Id"]).toBeUndefined();
  });
});

describe("withSpaceHeader", () => {
  it("adds the space to the request options, keeping the rest", () => {
    const init = { params: { path: { id: "x" } }, body: { a: 1 } };
    expect(withSpaceHeader<object>(init, "spc_b")).toEqual({
      ...init,
      headers: { "X-Space-Id": "spc_b" },
    });
  });

  it("lets a space the options already name win", () => {
    const init = { headers: { "X-Space-Id": "spc_own" } };
    expect(withSpaceHeader(init, "spc_b").headers).toEqual({ "X-Space-Id": "spc_own" });
  });

  it("leaves the options untouched without a space", () => {
    const init = { body: {} };
    expect(withSpaceHeader(init, null)).toBe(init);
  });
});

describe("mutationInSpace", () => {
  it("names the space on every request its mutate and mutateAsync send", async () => {
    const sent: unknown[] = [];
    const mutation = {
      mutate: (variables: unknown) => void sent.push(variables),
      mutateAsync: async (variables: unknown) => void sent.push(variables),
    } as unknown as UseMutationResult<void, Error, { body: object }, unknown>;
    const inSpace = mutationInSpace(mutation, "spc_b");
    inSpace.mutate({ body: {} });
    await inSpace.mutateAsync({ body: { x: 1 } });
    expect(sent).toEqual([
      { body: {}, headers: { "X-Space-Id": "spc_b" } },
      { body: { x: 1 }, headers: { "X-Space-Id": "spc_b" } },
    ]);
  });
});

describe("runAgentRequest", () => {
  it("names the space the launch was made in", () => {
    expect(runAgentRequest("@acme/reporter", { version: "draft" }, "spc_b")).toEqual({
      params: { path: { scope: "@acme", name: "reporter" }, query: { version: "draft" } },
      headers: { "X-Space-Id": "spc_b" },
      body: {},
    });
  });

  it("names none when the launch knows no space", () => {
    expect(runAgentRequest("@acme/reporter", {}, null)).not.toHaveProperty("headers");
  });
});
