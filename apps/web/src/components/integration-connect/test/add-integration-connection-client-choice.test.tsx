// SPDX-License-Identifier: Apache-2.0

/**
 * The connect-time client choice is an administrator's: « Ajouter » waits for the space's client
 * lists so a click can ask which client. A member connects through the list's `default`, and is
 * refused with the reason where none resolves. A row's reconnect reads the list for an
 * administrator only.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { integrationClient } from "../../../test/integration-client.ts";
import type { MenuAction } from "../../../lib/menu-action.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AddConnectionAction } = await import("../add-integration-connection.tsx");
const { useAddConnection } = await import("../use-integration-add-connection.tsx");
const { ConnectionActionsCell } =
  await import("../../integration-detail/integration-connection-cells.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const { TableRowActions } = await import("../../table-row-actions.tsx");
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

const TWO = [integrationClient("icl_a"), integrationClient("icl_b")];
const RESOLVED = { client_ref: "icl_a", inherited: true };

/** The header's « Ajouter » of a member who may connect. */
function Add({ canConfigure }: { canConfigure: boolean }) {
  const { flow } = useAddConnection({
    enabled: true,
    packageId: PACKAGE,
    detail: DETAIL,
    onConfigure: () => {},
    canConfigure,
    canConnect: true,
  });
  return <AddConnectionAction flow={flow} appearance="header" />;
}

function renderAdd(
  permissions: string[],
  {
    listLoaded = false,
    list = { default: null as typeof RESOLVED | null, data: [] as typeof TWO },
  } = {},
) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  if (listLoaded)
    queryClient.setQueryData(
      $api.queryOptions("get", CLIENTS, {
        params: {
          path: { packageId: PACKAGE, authKey: "primary" },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        },
      }).queryKey,
      {
        object: "list",
        hasMore: false,
        automatic: null,
        org_default_ref: null,
        default_enforced: false,
        ...list,
      },
    );
  const html = renderInSpace(
    <Add canConfigure={permissions.includes("integrations:configure")} />,
    { spanning: false, queryClient },
  );
  const listRead = queryClient.getQueryCache().findAll({ queryKey: ["get", CLIENTS] }).length > 0;
  return { html, listRead };
}

/** Whether the « Ajouter » button is disabled. */
const addDisabled = (html: string) =>
  /<button[^>]*\sdisabled=""[^>]*>(?:(?!<\/button>).)*Ajouter une connexion/.test(html);

describe("the connect-time client choice", () => {
  it("connects a member through the space's default once the list has answered", () => {
    const { html, listRead } = renderAdd(MEMBER);
    expect(listRead).toBe(true);
    expect(addDisabled(html)).toBe(true);
    const resolved = renderAdd(MEMBER, {
      listLoaded: true,
      list: { default: RESOLVED, data: TWO },
    });
    expect(addDisabled(resolved.html)).toBe(false);
  });

  it("refuses a member, saying why, where several clients serve and none is the default", () => {
    const { html } = renderAdd(MEMBER, { listLoaded: true, list: { default: null, data: TWO } });
    expect(addDisabled(html)).toBe(true);
    expect(html).toContain('data-testid="no-default-oauth-client"');
    // An administrator is asked which client instead.
    const admin = renderAdd(ADMIN, { listLoaded: true, list: { default: null, data: TWO } });
    expect(addDisabled(admin.html)).toBe(false);
  });

  it("CONTROL: reads the lists for an administrator and waits for them", () => {
    const { html, listRead } = renderAdd(ADMIN);
    expect(listRead).toBe(true);
    expect(addDisabled(html)).toBe(true);
  });

  it("CONTROL: lets the administrator click once the list has answered", () => {
    const list = { default: RESOLVED, data: TWO.slice(0, 1) };
    expect(addDisabled(renderAdd(ADMIN, { listLoaded: true, list }).html)).toBe(false);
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
    />,
    { spanning: false, queryClient },
  );
  // The hook always builds its query; a member's is disabled, on no package.
  const keyed = { params: { path: { packageId: PACKAGE } } };
  return queryClient.getQueryCache().findAll({ queryKey: ["get", CLIENTS, keyed] }).length > 0;
}

/**
 * The reconnect deed of an administrator's row, `clients` being what the server lists for that
 * reconnect.
 */
function reconnectAction(clients: ReturnType<typeof integrationClient>[]): MenuAction | undefined {
  const queryClient = memberSpaceClient([testSpace("spc_a", ADMIN)]);
  queryClient.setQueryData(
    $api.queryOptions("get", CLIENTS, {
      params: {
        path: { packageId: PACKAGE, authKey: "primary" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        query: { connection_id: CONNECTION.id },
      },
    }).queryKey,
    {
      object: "list",
      hasMore: false,
      default: null,
      automatic: null,
      org_default_ref: null,
      default_enforced: false,
      data: clients,
    },
  );
  let actions: MenuAction[] = [];
  // The menu's items sit in a portal: its deeds are read from the element that draws them.
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === TableRowActions) {
      actions = (node.props.actions as MenuAction[] | undefined) ?? [];
      return;
    }
    if (typeof node.type === "function") {
      return walk((node.type as (props: unknown) => ReactNode)(node.props));
    }
    walk(node.props.children as ReactNode);
  };
  function Probe() {
    walk(
      <ConnectionActionsCell
        connection={{
          ...CONNECTION,
          shared_space_ids: ["spc_b", "spc_c"],
        }}
        packageId={PACKAGE}
        authKey="primary"
        methodReady
        canCreate
        canRenew
        clientChoosable
        isOwn
        isAdmin
      />,
    );
    return null;
  }
  renderInSpace(<Probe />, { spanning: false, queryClient });
  return actions.find((action) => action.id === "reconnect");
}

describe("the client choice at reconnect", () => {
  it("reads no client list for a member", () => {
    expect(reconnectReadsList(MEMBER)).toBe(false);
  });

  it("CONTROL: reads it for an administrator", () => {
    expect(reconnectReadsList(ADMIN)).toBe(true);
  });

  it("holds the reconnect, saying why, when the server lists no client for it, and offers it once one is listed", () => {
    expect(reconnectAction([])).toMatchObject({
      disabled: true,
      reason: i18nModule.default.t("settings:integration.connection.reconnectNoClient"),
    });
    const listed = integrationClient("icl_b");
    expect(reconnectAction([listed])).toMatchObject({ disabled: false, reason: undefined });
  });
});
