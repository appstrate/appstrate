// SPDX-License-Identifier: Apache-2.0

/**
 * In « Tous les espaces » the clients table keeps the organization's level alone
 * (`organizationOnly`): its clients, registered at that level only, and nothing of a space —
 * neither the space's own clients nor the line naming the one its new connections use.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { components } from "../../../api/client.ts";
import type { IntegrationClient } from "../../../hooks/use-integrations.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { orgStore } = await import("../../../stores/org-store.ts");
const { spaceStore } = await import("../../../stores/space-store.ts");
const { render } = await import("../../../test/render.tsx");
const { testSpace } = await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const t = i18nModule.default.getFixedT("fr", "settings");

const ORG_ID = "org_c";
const SPACE_ID = "spc_c";
const PACKAGE = "@acme/gmail";
const GRANTS = ["integrations:read", "integrations:configure", "org-integrations:configure"];

const client = (level: "space" | "org", isDefault: boolean): IntegrationClient => ({
  client_ref: `${level}_a`,
  source: level,
  client_id: `${level}_a.apps.example.com`,
  is_default: isDefault,
  auto_provisioned: false,
  has_client_secret: true,
  token_endpoint_auth_method: null,
  redirect_uri: null,
  system_client_ref: null,
  available: true,
});

function table(organizationOnly: boolean): string {
  const qc = new QueryClient();
  const org: components["schemas"]["Organization"] = {
    id: ORG_ID,
    name: "C",
    slug: "c",
    icon: null,
    color: null,
    role: "admin",
    deleting_at: null,
    permissions: GRANTS,
    createdAt: "2026-09-05T00:00:00Z",
  };
  qc.setQueryData(["orgs"], [org]);
  qc.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": ORG_ID } } })
      .queryKey,
    { object: "list", data: [testSpace(SPACE_ID, GRANTS)], hasMore: false },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
      params: {
        path: { packageId: PACKAGE, authKey: "primary" },
        header: { "X-Org-Id": ORG_ID, "X-Space-Id": SPACE_ID },
      },
    }).queryKey,
    { object: "list", hasMore: false, data: [client("space", true)] },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {
      params: {
        path: { scope: "@acme", name: "gmail", authKey: "primary" },
        header: { "X-Org-Id": ORG_ID },
      },
    }).queryKey,
    { object: "list", hasMore: false, data: [client("org", true)] },
  );
  const orgSpy = spyOn(orgStore, "getInitialState").mockReturnValue({
    ...orgStore.getInitialState(),
    id: ORG_ID,
  });
  const spaceSpy = spyOn(spaceStore, "getInitialState").mockReturnValue({
    ...spaceStore.getInitialState(),
    id: SPACE_ID,
  });
  try {
    return render(
      <ClientsTable
        packageId={PACKAGE}
        authKey="primary"
        autoProvisioned={false}
        systemClients={[]}
        organizationOnly={organizationOnly}
      />,
      { queryClient: qc },
    );
  } finally {
    orgSpy.mockRestore();
    spaceSpy.mockRestore();
  }
}

describe("ClientsTable at the organization's level alone", () => {
  it("lists the organization's clients and none of the space's", () => {
    const html = table(true);
    expect(html).toContain("org_a.apps.example.com");
    expect(html).not.toContain("space_a.apps.example.com");
    expect(html).not.toContain("oauth-client-in-use-primary");
    expect(html).toContain(t("integration.clients.titleOrg").replace(/'/g, "&#x27;"));
  });

  it("registers at the organization's level only: one button, no menu of levels", () => {
    const html = table(true);
    expect(html).toContain("oauth-client-register-primary");
    expect(html).not.toContain("lucide-chevron-down");
  });

  it("CONTROL: with a space selected, both levels and the line naming the client in use", () => {
    const html = table(false);
    expect(html).toContain("org_a.apps.example.com");
    expect(html).toContain("space_a.apps.example.com");
    expect(html).toContain("oauth-client-in-use-primary");
    expect(html).toContain(t("integration.clients.levels").replace(/'/g, "&#x27;"));
    expect(html).toContain("lucide-chevron-down");
  });
});
