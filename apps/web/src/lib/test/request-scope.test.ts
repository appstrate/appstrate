// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { intentOf, scopeOfAddress } from "../request-scope.ts";

const orgs: Record<string, string> = { acme: "org_1", beta: "org_2" };
const resolve = (slug: string) => orgs[slug] ?? null;
const acting = (orgId: string) => (orgId === "org_1" ? "spc_act" : null);
const scope = (pathname: string) => scopeOfAddress(pathname, "read", resolve, acting);
const write = (pathname: string) => scopeOfAddress(pathname, "write", resolve, acting);

describe("scopeOfAddress", () => {
  it("sends the organization and the space the Studio's address names", () => {
    expect(scope("/o/acme/s/spc_1/agents")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(scope("/o/beta/s/spc_9/runs")).toEqual({ orgId: "org_2", spaceId: "spc_9" });
  });

  it("sends no space on a read under « Tous les espaces »: the call site names it", () => {
    expect(scope("/o/acme/s/all/agents")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/s/all/agents/@a/x")).toEqual({ orgId: "org_1", spaceId: null });
  });

  it("sends the transient action target on a write under « Tous les espaces », none before one", () => {
    expect(write("/o/acme/s/all/agents/@a/x")).toEqual({ orgId: "org_1", spaceId: "spc_act" });
    expect(write("/o/beta/s/all/runs")).toEqual({ orgId: "org_2", spaceId: null });
    // A space the address names wins over it.
    expect(write("/o/acme/s/spc_1/runs")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
  });

  it("sends the chat's space as the Studio's: the one its address names, none under `all`", () => {
    expect(scope("/o/acme/s/spc_1/chat/chs_1")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(write("/o/acme/s/spc_1/chat")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(scope("/o/acme/s/all/chat")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/s/all/chat/chs_1")).toEqual({ orgId: "org_1", spaceId: null });
    // A write takes the target an action chose there, as anywhere under « Tous les espaces ».
    expect(write("/o/beta/s/all/chat")).toEqual({ orgId: "org_2", spaceId: null });
  });

  it("sends nothing at the chat's former address", () => {
    expect(scope("/o/acme/chat/chs_1")).toEqual({ orgId: "org_1", spaceId: null });
    expect(write("/o/beta/chat")).toEqual({ orgId: "org_2", spaceId: null });
  });

  it("sends no space from the Organization frame, nothing from the Account frame", () => {
    expect(scope("/o/acme/settings/members")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/catalogue/agent")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/account/general")).toEqual({ orgId: null, spaceId: null });
  });

  it("sends nothing for an organization the reader does not belong to, or a former address", () => {
    expect(scope("/o/other/s/spc_1/agents")).toEqual({ orgId: null, spaceId: null });
    expect(scope("/agents")).toEqual({ orgId: null, spaceId: null });
  });

  it("reads only GET and HEAD as reads", () => {
    expect(intentOf("GET")).toBe("read");
    expect(intentOf("HEAD")).toBe("read");
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(intentOf(method)).toBe("write");
  });
});
