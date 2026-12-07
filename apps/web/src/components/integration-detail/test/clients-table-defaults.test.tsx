// SPDX-License-Identifier: Apache-2.0

/**
 * A space's default client is set from inside that space: in « Tous les espaces » its field is not
 * drawn, while the organization's default stays with whoever manages the organization's clients.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
type IntegrationClient = import("../../../hooks/use-integrations.ts").IntegrationClient;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const PACKAGE = "@acme/gmail";
const ORG_MANAGER = ["integrations:read", "integrations:configure", "org-integrations:configure"];

/** A client homed in `home`; `over` widens its reach. */
function client(
  ref: string,
  home: string,
  over: Partial<IntegrationClient> = {},
): IntegrationClient {
  return {
    client_ref: ref,
    home_space_id: home,
    all_personal_spaces: false,
    all_team_spaces: false,
    space_ids: [],
    actions: { edit: true, delete: true, manage_access: true },
    client_id: `${ref}.apps.example.com`,
    client_id_fingerprint: null,
    last_refresh_error: null,
    last_refresh_error_at: null,
    auto_provisioned: false,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

/** Reaches every space of the organization. */
const orgWide = (ref: string, home: string) =>
  client(ref, home, { all_personal_spaces: true, all_team_spaces: true });

function renderTable({ overview, loaded = true }: { overview: boolean; loaded?: boolean }) {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ORG_MANAGER),
    testSpace("spc_b", ORG_MANAGER),
  ]);
  const envelope = (clients: IntegrationClient[]) => ({
    object: "list",
    hasMore: false,
    default: { client_ref: "org_a", inherited: false },
    org_default_ref: "org_a",
    data: clients,
  });
  if (loaded) {
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
        params: {
          path: { packageId: PACKAGE, authKey: "primary" },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        },
      }).queryKey,
      envelope([orgWide("org_a", "spc_b"), client("sp_1", "spc_a")]),
    );
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {
        params: {
          path: { scope: "@acme", name: "gmail", authKey: "primary" },
          header: { "X-Org-Id": "org_1" },
        },
      }).queryKey,
      envelope([orgWide("org_a", "spc_b"), client("sp_1", "spc_a"), client("sp_9", "spc_b")]),
    );
  }
  return renderInSpace(
    <ClientsTable
      packageId={PACKAGE}
      authKey="primary"
      autoProvisioned={false}
      systemClients={[]}
    />,
    { overview, queryClient, orgId: "org_1", spaceId: "spc_a" },
  );
}

describe("the default-client fields", () => {
  it("draws no space field in « Tous les espaces », the org's for its manager", () => {
    const html = renderTable({ overview: true });
    expect(html).not.toContain("space-default-client-primary");
    expect(html).toContain("org-default-client-primary");
  });

  it("CONTROL: draws both inside the space", () => {
    const html = renderTable({ overview: false });
    expect(html).toContain("space-default-client-primary");
    expect(html).toContain("org-default-client-primary");
  });

  it("lists, inside the space, only the clients reaching it, each under its home space", () => {
    const html = renderTable({ overview: false });
    expect(html).toContain("oauth-client-access-org_a");
    expect(html).toContain("oauth-client-access-sp_1");
    expect(html).not.toContain("oauth-client-access-sp_9");
    expect(html).toContain('data-testid="oauth-client-owner-org_a"><span');
    expect(html).toContain('title="Studio"');
    expect(html).toContain('title="Atelier"');
    expect(html).toContain('title="Tous les espaces"');
    expect(html).toContain('title="Son espace seulement"');
  });

  it("lists, in « Tous les espaces », the org list's clients", () => {
    const html = renderTable({ overview: true });
    for (const ref of ["org_a", "sp_1", "sp_9"]) {
      expect(html).toContain(`oauth-client-access-${ref}`);
    }
  });

  it("waits with one field per field to come, plus the organization's heading", () => {
    // A field's select bar, and the group heading's line.
    const count = (html: string, cls: string) => html.split(cls).length - 1;
    const inSpace = renderTable({ overview: false, loaded: false });
    const overview = renderTable({ overview: true, loaded: false });
    expect(count(inSpace, "mt-3 h-10")).toBe(2);
    expect(count(overview, "mt-3 h-10")).toBe(1);
    expect(count(inSpace, "text-base font-semibold")).toBe(1);
  });
});
