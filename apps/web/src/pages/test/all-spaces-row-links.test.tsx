// SPDX-License-Identifier: Apache-2.0

/**
 * Under « Tous les espaces », a row opens its page under `all` (the route accepts that scope); the
 * page derives its read space from the resource. A row never retargets the address to one space.
 * A skill's row opens its Studio page too, never its sheet.
 */

import { describe, expect, it } from "bun:test";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { PackageIndexPage } = await import("../package-index.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [
  testSpace("spc_a", ["agents:read", "skills:read"], "Studio"),
  testSpace("spc_b", ["agents:read", "skills:read"], "Coffre"),
];

const agent = (space_ids: string[]) => ({
  id: "@acme/reporter",
  space_ids,
  home_space_id: space_ids[0],
  source: "local" as const,
  version: "1.0.0",
  description: "Rapporte",
  scope: "@acme",
  icon: null,
  color: null,
  display_name: "Rapporteur",
  keywords: [],
  dependencies: { integrations: {} },
  integrations: [],
  running_runs: 0,
  unread_count: 0,
  published: true,
  type: "agent" as const,
  forked_from: null,
});

describe("the agent index under « Tous les espaces »", () => {
  it.each([["spc_a"], ["spc_b"]])("links a row of %s under `all`", (home) => {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(["agents", "org_1", "across-spaces"], [agent([home])]);
    const html = renderInSpace(
      <SidebarProvider>
        <PackageIndexPage type="agent" />
      </SidebarProvider>,
      { spanning: true, readSpace: false, queryClient, rest: "agents" },
    );
    expect(html).toContain('href="/o/acme/s/all/agents/@acme/reporter"');
    expect(html).not.toMatch(/href="\/o\/acme\/s\/spc_[^"]*\/agents\/@acme\/reporter"/);
  });
});

const skill = {
  id: "@acme/notes",
  space_ids: ["spc_a", "spc_b"],
  source: "local" as const,
  name: "Notes",
  description: null,
  icon: null,
  keywords: [],
  version: "1.0.0",
  scope: null,
  forked_from: null,
  created_by: null,
  created_by_name: null,
  createdAt: "2026-09-05T10:00:00Z",
  updatedAt: "2026-09-05T10:00:00Z",
  used_by_agents: 2,
  auto_installed: false,
  home_space_id: "spc_a",
  home_writable: true,
  home_deletable: true,
  home_shareable: true,
};

describe("the skill index", () => {
  it.each([
    ["« Tous les espaces »", true, ["packages", "skills", "org_1", "across-spaces"], "all"],
    ["one space", false, ["packages", "skills", "org_1", "spc_a"], "spc_a"],
  ])("links a row to the skill's Studio page in %s", (_scope, overview, key, space) => {
    // The sheet would open for the reader (`spaces:read`, and the library lists it): the row
    // leads to the Studio page all the same.
    const queryClient = memberSpaceClient(
      SPACES.map((space) => ({ ...space, permissions: [...space.permissions, "spaces:read"] })),
    );
    queryClient.setQueryData(key, [skill]);
    // Under « Tous les espaces » no space is selected: the organization's own set decides.
    queryClient.setQueryData(
      ["orgs"],
      [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: ["spaces:read"] }],
    );
    queryClient.setQueryData(
      ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
      { spaces: [], packages: { agent: [], skill: [libraryItem()], integration: [] } },
    );
    const html = renderInSpace(
      <SidebarProvider>
        <PackageIndexPage type="skill" />
      </SidebarProvider>,
      { spanning: overview, readSpace: false, queryClient, rest: "skills" },
    );
    expect(html).toContain(`href="/o/acme/s/${space}/skills/@acme/notes"`);
    expect(html).not.toContain('href="/o/acme/packages/@acme/notes"');
    // The dependents counter counts the organization's agents, not this space's.
    expect(html.replace(/&#x27;/g, "'")).toContain("Utilisé par 2 agents de l'organisation");
  });
});
