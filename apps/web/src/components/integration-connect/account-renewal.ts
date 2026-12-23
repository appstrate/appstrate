// SPDX-License-Identifier: Apache-2.0

import type { TFunction } from "i18next";
import { Plus, RefreshCw } from "lucide-react";
import type { MeConnectionEntry } from "@appstrate/shared-types";
import type { MenuAction } from "../../lib/menu-action";
import { reconnectBlockedKey } from "./connection-ownership";
import { reconnectWithScopesAction } from "./reconnect-with-scopes";
import type { useHostedConnectPopup } from "./use-hosted-connect-popup";

/**
 * How a row of « Mes connexions » is brought back: its renewal, greyed with the reason when the
 * server refuses it, and for a dead one the replacement it can be given. `note` says what becomes
 * of a dead row that cannot be renewed. `t` reads `settings`, `common` and `agents`.
 */
export function accountRenewal(
  conn: Pick<
    MeConnectionEntry,
    | "connection_id"
    | "auth_key"
    | "org"
    | "needs_reconnection"
    | "requested_scopes"
    | "reconnect_space_id"
    | "reconnect_blocked_by"
    | "replacement_space_id"
  >,
  packageId: string,
  openPopup: ReturnType<typeof useHostedConnectPopup>["openPopup"],
  t: TFunction,
): { actions: MenuAction[]; note: string | null } {
  const spaceOf = (spaceId: string | null) =>
    spaceId === null ? undefined : { orgId: conn.org.id, spaceId };
  const renewIn = spaceOf(conn.reconnect_space_id);
  const replaceIn = spaceOf(conn.replacement_space_id);
  const blockedKey = reconnectBlockedKey(conn.reconnect_blocked_by);
  const target = { packageId, authKey: conn.auth_key };
  return {
    actions: [
      {
        id: "reconnect",
        label: t("btn.reconnect", { ns: "common" }),
        icon: RefreshCw,
        onSelect: () =>
          renewIn &&
          void openPopup({ ...target, connectionId: conn.connection_id, space: renewIn }),
        reason: blockedKey ? t(blockedKey) : undefined,
        testId: `connection-reconnect-${conn.connection_id}`,
      },
      reconnectWithScopesAction({
        ...target,
        label: t("integration.connection.reconnectWithScopes"),
        openPopup,
        enabled: renewIn !== undefined,
        connectionId: conn.connection_id,
        scopes: conn.requested_scopes,
        space: renewIn,
        testId: `connection-reconnect-scopes-${conn.connection_id}`,
      }),
      {
        id: "replacement",
        label: t("integration.connection.replace"),
        icon: Plus,
        onSelect: () => replaceIn && void openPopup({ ...target, space: replaceIn }),
        hidden: !replaceIn,
        testId: `connection-replacement-${conn.connection_id}`,
      },
    ],
    note:
      conn.needs_reconnection && !renewIn
        ? t(
            replaceIn
              ? "detail.integrationMemberPicker.referencesStay"
              : "detail.integrationMemberPicker.askForReplacement",
            { ns: "agents" },
          )
        : null,
  };
}
