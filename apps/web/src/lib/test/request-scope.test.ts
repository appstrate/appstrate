// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { scopeOfAddress } from "../request-scope.ts";

const orgs: Record<string, string> = { acme: "org_1", beta: "org_2" };
const resolve = (slug: string) => orgs[slug] ?? null;
const acting = (orgId: string) => (orgId === "org_1" ? "spc_act" : null);
const scope = (pathname: string) => scopeOfAddress(pathname, resolve, acting);

describe("scopeOfAddress", () => {
  it("sends the organization and the space the Studio's address names", () => {
    expect(scope("/o/acme/s/spc_1/agents")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(scope("/o/beta/s/spc_9/runs")).toEqual({ orgId: "org_2", spaceId: "spc_9" });
  });

  it("sends the tab's acting space where a Work address names none", () => {
    expect(scope("/o/acme/s/all/agents")).toEqual({ orgId: "org_1", spaceId: "spc_act" });
    expect(scope("/o/acme/chat/cs_1")).toEqual({ orgId: "org_1", spaceId: "spc_act" });
    expect(scope("/o/beta/s/all/runs")).toEqual({ orgId: "org_2", spaceId: null });
  });

  it("sends no space from the Organization frame, nothing from the Account frame", () => {
    expect(scope("/o/acme/settings/members")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/catalogue/agent")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/account/general")).toEqual({ orgId: null, spaceId: null });
  });

  it("sends nothing for an organization the reader does not belong to, or a former address", () => {
    expect(scope("/o/other/s/spc_1/agents")).toEqual({ orgId: null, spaceId: null });
    expect(scope("/agents")).toEqual({ orgId: null, spaceId: null });
    expect(scope("/o/acme/s/bogus/agents")).toEqual({ orgId: null, spaceId: null });
  });
});
