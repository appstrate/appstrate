// SPDX-License-Identifier: Apache-2.0

/**
 * A locked row's menu says whose lock refuses delete and unshare. The organization's (inherited
 * from « Tous les espaces ») is named as such and leads to its connection rules, for whoever
 * configures them there (`org-integrations:configure`) only; a space's keeps its own hint.
 */

import { describe, expect, it } from "bun:test";
import { isValidElement, type ReactNode } from "react";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ConnectionActionsCell } = await import("../integration-connection-cells.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { TableRowActions } = await import("../../table-row-actions.tsx");
const i18nModule = await import("../../../i18n.ts");
type ConnectionRow = import("../../../lib/connection-rows.ts").ConnectionRow;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const t = (key: string) => i18nModule.default.t(`settings:${key}`);

const PACKAGE = "@acme/gmail";
const MEMBER = ["integrations:read", "integrations:connect"];
const ORG_ADMIN = [...MEMBER, "integrations:configure", "org-integrations:configure"];
const LINK_ID = "connection-org-lock-conn_1";

const CONNECTION = {
  id: "conn_1",
  integration_package_id: PACKAGE,
  label: "ada@example.test",
  scope: "org",
  rowSpaceId: "spc_a",
  rowSpaceIds: ["spc_a"],
  allowed_actions: [],
  needs_reconnection: false,
  requested_scopes: [],
} as unknown as ConnectionRow;

/** The elements of `node`, depth first, without rendering components. */
function elementsOf(node: ReactNode): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elementsOf(node.props.children as ReactNode)];
}

/** What the row's menu holds besides its deeds, `permissions` being the caller's in the space. */
function menuOf(
  lock: Pick<ConnectionRow, "locked_by" | "locked_by_level">,
  permissions: string[],
): ReturnType<typeof elementsOf> {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  let children: ReactNode = null;
  // The menu sits in a portal: its content is read from the element that draws it.
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if (node.type === TableRowActions) {
      children = node.props.children as ReactNode;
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
        connection={{ ...CONNECTION, ...lock }}
        packageId={PACKAGE}
        authKey="primary"
        methodReady
        canCreate
        canRenew={false}
        isOwn
        isAdmin={permissions.includes("integrations:configure")}
      />,
    );
    return null;
  }
  renderInSpace(<Probe />, { spanning: false, queryClient });
  return elementsOf(children);
}

const texts = (menu: ReturnType<typeof elementsOf>) =>
  menu.flatMap((el) => (typeof el.props.children === "string" ? [el.props.children] : []));
const orgLink = (menu: ReturnType<typeof elementsOf>) =>
  menu.find((el) => el.props["data-testid"] === LINK_ID);

describe("a locked row's menu", () => {
  it("names the organization's default and leads to its rules in « Tous les espaces »", () => {
    const menu = menuOf({ locked_by: "org_default", locked_by_level: "organization" }, ORG_ADMIN);
    expect(texts(menu)).toContain(t("integration.connection.lock.orgDefault"));
    const link = orgLink(menu);
    expect(link).toBeDefined();
    const to = (link!.props.render as { props: { to: string } }).props.to;
    expect(to).toBe(`/o/acme/s/all/integrations/${PACKAGE}?section=access#configuration`);
  });

  it("names the organization's pin without a link for whoever does not configure it there", () => {
    const menu = menuOf({ locked_by: "admin_pin", locked_by_level: "organization" }, [
      ...MEMBER,
      "integrations:configure",
    ]);
    expect(texts(menu)).toContain(t("integration.connection.lock.orgPinAsk"));
    expect(orgLink(menu)).toBeUndefined();
  });

  it("keeps the space's hint, without the organization's link, for a lock of the space", () => {
    const menu = menuOf({ locked_by: "org_default", locked_by_level: "space" }, ORG_ADMIN);
    expect(texts(menu)).toContain(t("integration.connection.lock.spaceDefault"));
    expect(orgLink(menu)).toBeUndefined();
  });
});
