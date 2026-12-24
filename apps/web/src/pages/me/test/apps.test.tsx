// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { $api, type components } from "../../../api/client.ts";
import { ownOrgMcpGrants } from "../../../lib/access-grants.ts";
import { orgSlugStore } from "../../../lib/request-scope.ts";
import { render } from "../../../test/render.tsx";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { MeAppsPage } from "../apps.tsx";

// The connection snippets are built on the page's own origin.
installFakeStorage({
  __APP_CONFIG__: { features: { oidc: true, mcp: true }, trustedOrigins: [] },
  location: { origin: "https://appstrate.test" },
});

await i18nReady;
await i18n.changeLanguage("fr");

type Org = components["schemas"]["Organization"];
type Grant = components["schemas"]["AccessGrant"];

function orgFixture(permissions: string[]): Org {
  return {
    id: "org_apps",
    name: "Apps",
    slug: "apps",
    icon: null,
    color: null,
    role: "member",
    deleting_at: null,
    permissions,
    createdAt: "2026-12-01T00:00:00Z",
  };
}

function renderPage(org: Org, ownGrants?: Grant[]): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  if (ownGrants) {
    queryClient.setQueryData($api.queryOptions("get", "/api/auth/access-grants", {}).queryKey, {
      object: "list",
      data: ownGrants,
      hasMore: false,
    });
  }
  queryClient.setQueryData(["orgs"], [org]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": org.id } } })
      .queryKey,
    { object: "list", data: [], hasMore: false },
  );
  const slugs = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { [org.slug]: org.id },
  });
  try {
    return render(<MeAppsPage />, {
      queryClient,
      initialEntries: [`/o/${org.slug}/me/apps`],
    });
  } finally {
    slugs.mockRestore();
  }
}

describe("« Connecter une application » page", () => {
  it("explains how to connect, then lists the reader's own apps here, for every member", () => {
    const html = renderPage(orgFixture([]));
    expect(html).toContain(i18n.t("settings:orgSettings.mcpTitle"));
    expect(html).toContain(i18n.t("settings:appsPage.ownTitle"));
    expect(html).toContain('href="/account/devices"');
  });

  it("draws each block only while the module serving it loads", () => {
    const features = window.__APP_CONFIG__.features;
    try {
      window.__APP_CONFIG__.features = { ...features, mcp: false };
      const lists = renderPage(orgFixture([]));
      expect(lists).not.toContain(i18n.t("settings:orgSettings.mcpTitle"));
      expect(lists).toContain(i18n.t("settings:appsPage.ownTitle"));

      window.__APP_CONFIG__.features = { ...features, oidc: false };
      const instructions = renderPage(orgFixture([]));
      expect(instructions).toContain(i18n.t("settings:orgSettings.mcpTitle"));
      expect(instructions).not.toContain(i18n.t("settings:appsPage.ownTitle"));
    } finally {
      window.__APP_CONFIG__.features = features;
    }
  });

  it("adds the organization-wide list for a holder of access-grants:read only", () => {
    const title = i18n.t("settings:orgAccessGrants.title");
    expect(renderPage(orgFixture([]))).not.toContain(title);
    expect(renderPage(orgFixture(["access-grants:read"]))).toContain(title);
  });
});

describe("the reader's own apps here", () => {
  const base: Grant = {
    id: "mcg_1",
    kind: "mcp",
    client_name: "Claude",
    client_origin: null,
    client_registration: null,
    device_name: null,
    user_agent: null,
    last_used_ip: null,
    target: { orgId: "org_apps", org_name: "Apps", spaceId: null, space_name: null },
    session_count: 1,
    read_only: false,
    lastUsedAt: null,
    createdAt: "2026-12-01T00:00:00Z",
  };

  it("keeps the MCP grants of this organization and of its spaces, nothing else", () => {
    const inSpace: Grant = {
      ...base,
      id: "mcg_2",
      target: { orgId: "org_apps", org_name: "Apps", spaceId: "spc_1", space_name: "Ops" },
    };
    const elsewhere: Grant = {
      ...base,
      id: "mcg_3",
      target: { orgId: "org_other", org_name: "Other", spaceId: null, space_name: null },
    };
    const cli: Grant = { ...base, id: "crf_1", kind: "cli", target: null };
    expect(ownOrgMcpGrants([base, inSpace, elsewhere, cli], "org_apps").map((g) => g.id)).toEqual([
      "mcg_1",
      "mcg_2",
    ]);
  });

  it("says an app only reads ahead of its origin, and nothing of one that acts or is unknown", () => {
    const local: Grant = { ...base, client_registration: "dynamic" };
    const org = orgFixture([]);
    const origin = i18n.t("settings:accessGrants.originLocal");
    const sessions = i18n.t("settings:accessGrants.sessionCount", { count: 2 });
    expect(renderPage(org, [{ ...local, read_only: true }])).toContain(
      `>Lecture seule · ${origin}<`,
    );
    expect(renderPage(org, [{ ...local, read_only: true, session_count: 2 }])).toContain(
      `>Lecture seule · ${origin} · ${sessions}<`,
    );
    for (const read_only of [false, null]) {
      expect(renderPage(org, [{ ...local, read_only }])).toContain(`>${origin}<`);
    }
  });
});
