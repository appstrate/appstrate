// SPDX-License-Identifier: Apache-2.0

/**
 * The credit gauge shows from the warning threshold, where the billing tab it links to opens: the
 * billing module loaded and `billing:read` granted. Anywhere else it is not drawn.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { $api, type components } from "../../api/client.ts";
import { SidebarCredits } from "../sidebar-credits.tsx";
import { renderInSpace } from "../../test/space-context.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

const appConfig = { features: { billing: false } as Record<string, boolean>, trustedOrigins: [] };
installFakeStorage({ __APP_CONFIG__: appConfig });

await i18nReady;
await i18n.changeLanguage("fr");

const ORG_ID = "org_credits";

const billing = (usage_percent: number): components["schemas"]["BillingAccount"] => ({
  plan: { id: "starter", name: "Starter" },
  plans: [],
  usage_percent,
  credits_used: usage_percent * 10,
  credit_quota: 1000,
  period_end: null,
  status: "active",
  plan_action: "plan-change",
  upgrades: [],
});

/** The gauge at `usage` percent of the quota, `null` while billing is still being read. */
function gauge(permissions: string[], usage: number | null = 70): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  const org: components["schemas"]["Organization"] = {
    id: ORG_ID,
    name: "Credits",
    slug: "credits",
    icon: null,
    color: null,
    role: "admin",
    deleting_at: null,
    permissions,
    createdAt: "2026-09-05T00:00:00Z",
  };
  queryClient.setQueryData(["orgs"], [org]);
  if (usage !== null) {
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/billing", { params: { header: { "X-Org-Id": ORG_ID } } })
        .queryKey,
      billing(usage),
    );
  }
  // No space: the organization's grants decide.
  return renderInSpace(<SidebarCredits />, {
    queryClient,
    spanning: true,
    readSpace: false,
    spaceId: null,
    orgId: ORG_ID,
  });
}

describe("the sidebar credit gauge", () => {
  afterEach(() => {
    appConfig.features.billing = false;
  });

  it("shows the credits used against the quota, linking to billing", () => {
    appConfig.features.billing = true;
    const html = gauge(["billing:read"]);
    expect(html).toContain('href="/o/acme/settings/billing"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="70"');
    expect(html).toContain("Crédits");
  });

  it("is not drawn below 70 % of the quota, nor while billing is read", () => {
    appConfig.features.billing = true;
    expect(gauge(["billing:read"], 69)).toBe("");
    expect(gauge(["billing:read"], null)).toBe("");
  });

  it("is not drawn without billing:read", () => {
    appConfig.features.billing = true;
    expect(gauge([])).toBe("");
  });

  it("is not drawn where the billing module is not loaded", () => {
    expect(gauge(["billing:read"])).toBe("");
  });
});
