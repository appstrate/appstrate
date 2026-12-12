// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { scopeOfAddress } from "../request-scope.ts";

const orgs: Record<string, string> = { acme: "org_1", beta: "org_2" };
const resolve = (slug: string) => orgs[slug] ?? null;
const scope = (pathname: string) => scopeOfAddress(pathname, resolve);

describe("scopeOfAddress", () => {
  it("sends the organization and the space the Studio's address names", () => {
    expect(scope("/o/acme/s/spc_1/agents")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(scope("/o/beta/s/spc_9/runs")).toEqual({ orgId: "org_2", spaceId: "spc_9" });
  });

  it("sends no space under « Tous les espaces », read or write: the call site names it", () => {
    expect(scope("/o/acme/s/all/agents")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/s/all/agents/@a/x")).toEqual({ orgId: "org_1", spaceId: null });
  });

  it("sends no space from a package sheet: its requests name the space they act in", () => {
    expect(scope("/o/acme/packages/@a/x")).toEqual({ orgId: "org_1", spaceId: null });
  });

  it("sends the chat's space as the Studio's: the one its address names, none under `all`", () => {
    expect(scope("/o/acme/s/spc_1/chat/chs_1")).toEqual({ orgId: "org_1", spaceId: "spc_1" });
    expect(scope("/o/acme/s/all/chat")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/s/all/chat/chs_1")).toEqual({ orgId: "org_1", spaceId: null });
  });

  it("sends no space from the Organization shell, nothing from the Account shell", () => {
    expect(scope("/o/acme/settings/members")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/o/acme/catalogue/agent")).toEqual({ orgId: "org_1", spaceId: null });
    expect(scope("/account/general")).toEqual({ orgId: null, spaceId: null });
  });

  it("sends nothing for an organization the reader does not belong to", () => {
    expect(scope("/o/other/s/spc_1/agents")).toEqual({ orgId: null, spaceId: null });
  });
});
