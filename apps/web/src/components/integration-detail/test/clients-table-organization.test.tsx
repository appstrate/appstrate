// SPDX-License-Identifier: Apache-2.0

/**
 * In « Tous les espaces » the clients table keeps the organization's level alone: its clients,
 * registered at that level only, its default, and nothing of a space — neither the space's own
 * clients nor the space's default field.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationClient } from "../../../hooks/use-integrations.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const t = i18nModule.default.getFixedT("fr", "settings");

const PACKAGE = "@acme/gmail";
const GRANTS = ["integrations:read", "integrations:configure", "org-integrations:configure"];

const client = (level: "space" | "org"): IntegrationClient => ({
  client_ref: `${level}_a`,
  source: level,
  client_id: `${level}_a.apps.example.com`,
  auto_provisioned: false,
  has_client_secret: true,
  token_endpoint_auth_method: null,
  redirect_uri: null,
  system_client_ref: null,
  available: true,
  connection_count: 0,
  createdAt: "2026-09-05T00:00:00Z",
});

/** The header's register button, alone: a chevron there opens the menu of levels. */
const registerButton = (html: string) =>
  /<button[^>]*data-testid="oauth-client-register-primary"[^>]*>.*?<\/button>/s.exec(html)?.[0] ??
  "";

function table(overview: boolean): string {
  // Two spaces: « Tous les espaces » is offered only past one.
  const qc = memberSpaceClient([testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)]);
  qc.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
      params: {
        path: { packageId: PACKAGE, authKey: "primary" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      },
    }).queryKey,
    {
      object: "list",
      hasMore: false,
      default: null,
      org_default_ref: "org_a",
      data: [client("space"), client("org")],
    },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {
      params: {
        path: { scope: "@acme", name: "gmail", authKey: "primary" },
        header: { "X-Org-Id": "org_1" },
      },
    }).queryKey,
    { object: "list", hasMore: false, org_default_ref: "org_a", data: [client("org")] },
  );
  return renderInSpace(
    <ClientsTable
      packageId={PACKAGE}
      authKey="primary"
      autoProvisioned={false}
      systemClients={[]}
    />,
    { overview, queryClient: qc },
  );
}

describe("ClientsTable in « Tous les espaces »", () => {
  it("lists the organization's clients and none of the space's", () => {
    const html = table(true);
    expect(html).toContain("org_a.apps.example.com");
    expect(html).not.toContain("space_a.apps.example.com");
    expect(html).toContain(t("integration.clients.titleOrg").replace(/'/g, "&#x27;"));
  });

  it("keeps the organization's default field and drops the space's", () => {
    const html = table(true);
    expect(html).toContain("org-default-client-primary");
    expect(html).not.toContain("oauth-client-space-default-primary");
  });

  it("names the organization's default, read from the organization's list", () => {
    expect(table(true)).not.toContain(t("integration.clients.orgDefault.none"));
    expect(table(false)).not.toContain(t("integration.clients.orgDefault.none"));
  });

  it("registers at the organization's level only: one button, no menu of levels", () => {
    const html = table(true);
    expect(registerButton(html)).not.toBe("");
    expect(registerButton(html)).not.toContain("lucide-chevron-down");
  });

  it("CONTROL: with a space selected, both levels, both defaults and the menu of levels", () => {
    const html = table(false);
    expect(html).toContain("org_a.apps.example.com");
    expect(html).toContain("space_a.apps.example.com");
    expect(html).toContain("oauth-client-space-default-primary");
    expect(html).toContain("org-default-client-primary");
    expect(registerButton(html)).toContain("lucide-chevron-down");
  });
});
