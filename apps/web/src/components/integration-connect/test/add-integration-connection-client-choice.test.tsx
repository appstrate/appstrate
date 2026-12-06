// SPDX-License-Identifier: Apache-2.0

/**
 * The connect-time client choice is an administrator's: only someone who configures the space reads
 * the client lists, and « Ajouter » (or a row's reconnect) waits for them so a click can ask which
 * client. A member's entry reads nothing and connects at once through the default.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AddIntegrationConnection, AddIntegrationConnectionScope } =
  await import("../add-integration-connection.tsx");
const { ConnectionActionsCell } =
  await import("../../integration-detail/integration-connection-cells.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
type IntegrationDetailWire = import("../../../hooks/use-integrations.ts").IntegrationDetailWire;
type ConnectionRow = import("../../../lib/connection-rows.ts").ConnectionRow;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const PACKAGE = "@acme/gmail";
const CLIENTS = "/api/integrations/{packageId}/auths/{authKey}/clients";
const MEMBER = ["integrations:read", "integrations:connect"];
const ADMIN = [...MEMBER, "integrations:configure"];

const DETAIL = {
  manifest: { auths: { primary: { type: "oauth2" } } },
  auths: [
    {
      auth_key: "primary",
      type: "oauth2",
      connections: [],
      has_oauth_client: true,
      system_clients: [],
      client_auto_provisioned: false,
    },
  ],
} as unknown as IntegrationDetailWire;

function renderAdd(permissions: string[], { listLoaded = false } = {}) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  if (listLoaded)
    queryClient.setQueryData(
      $api.queryOptions("get", CLIENTS, {
        params: {
          path: { packageId: PACKAGE, authKey: "primary" },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        },
      }).queryKey,
      { object: "list", hasMore: false, default: null, org_default_ref: null, data: [] },
    );
  const html = renderInSpace(
    <AddIntegrationConnectionScope
      enabled
      packageId={PACKAGE}
      detail={DETAIL}
      onConfigure={() => {}}
      canConfigure={permissions.includes("integrations:configure")}
      canConnect
    >
      <AddIntegrationConnection appearance="header" />
    </AddIntegrationConnectionScope>,
    { overview: false, queryClient },
  );
  const listRead = queryClient.getQueryCache().findAll({ queryKey: ["get", CLIENTS] }).length > 0;
  return { html, listRead };
}

/** Whether the « Ajouter » button is disabled. */
const addDisabled = (html: string) =>
  /<button[^>]*\sdisabled=""[^>]*>(?:(?!<\/button>).)*Ajouter une connexion/.test(html);

describe("the connect-time client choice", () => {
  it("reads no client list for a member, whose « Ajouter » connects at once", () => {
    const { html, listRead } = renderAdd(MEMBER);
    expect(listRead).toBe(false);
    expect(addDisabled(html)).toBe(false);
  });

  it("CONTROL: reads the lists for an administrator and waits for them", () => {
    const { html, listRead } = renderAdd(ADMIN);
    expect(listRead).toBe(true);
    expect(addDisabled(html)).toBe(true);
  });

  it("CONTROL: lets the administrator click once the list has answered", () => {
    expect(addDisabled(renderAdd(ADMIN, { listLoaded: true }).html)).toBe(false);
  });
});

const CONNECTION = {
  id: "conn_1",
  label: "ada@example.test",
  scope: "space",
  rowSpaceId: "spc_a",
  rowSpaceIds: ["spc_a"],
  allowed_actions: [],
  locked_by: null,
  needs_reconnection: false,
  requested_scopes: [],
} as unknown as ConnectionRow;

/** Whether rendering a row's actions as `permissions` created a read of the space's client list. */
function reconnectReadsList(permissions: string[]): boolean {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  renderInSpace(
    <ConnectionActionsCell
      connection={CONNECTION}
      packageId={PACKAGE}
      authKey="primary"
      methodReady
      canCreate
      canRenew
      clientChoosable
      isOwn
      isAdmin={permissions.includes("integrations:configure")}
      renaming={false}
      onRename={() => {}}
    />,
    { overview: false, queryClient },
  );
  // The hook always builds its query; a member's is disabled, on no package.
  const keyed = { params: { path: { packageId: PACKAGE } } };
  return queryClient.getQueryCache().findAll({ queryKey: ["get", CLIENTS, keyed] }).length > 0;
}

describe("the client choice at reconnect", () => {
  it("reads no client list for a member", () => {
    expect(reconnectReadsList(MEMBER)).toBe(false);
  });

  it("CONTROL: reads it for an administrator", () => {
    expect(reconnectReadsList(ADMIN)).toBe(true);
  });
});
