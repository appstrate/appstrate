// SPDX-License-Identifier: Apache-2.0

/**
 * The column sets of the integration detail's two tables (`connections-table.tsx`,
 * `clients-table.tsx`).
 *
 * Both are the same FAMILY as the models, credentials and proxies tables. A
 * stable provenance value gets its own text column; badges are reserved for
 * row states that benefit from visual emphasis.
 *
 * A cell that needs its own state or its own mutation is a COMPONENT, not a
 * closure: `cell` is called during the table's render, so a hook inside one
 * would be a hook inside a loop. Those components live in
 * `integration-connection-cells.tsx` — the row's controls each own their state,
 * the rename in the account cell and the confirmation in the actions cell,
 * rather than one row component holding both.
 */

import { Badge } from "@appstrate/ui/components/badge";
import { InfoTip } from "@appstrate/ui/components/info-tip";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Share2, Trash2 } from "lucide-react";
import type { DataColumn } from "../data-table";
import { TableRowActions } from "../table-row-actions";
import { rowActionsColumn } from "../row-actions-column";
import { CellDate, CellEmpty, CellRelativeTime, CellText } from "../table-cells";
import { isConnectionOwnedBy } from "../integration-connect/connection-ownership";
import type { ConnectionAuthContext } from "../../lib/integration-presentation";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { ConnectionRow } from "../../lib/connection-rows";
import { useRowSpacesColumn } from "../space-column";
import { ScopeSummaryText } from "../integration-connect/scope-summary-text";
import { formatDateField } from "../../lib/format-date";
import { useCurrentSpaceId } from "../../hooks/use-scope";
import { clientDisplayName, defaultBadges, type ClientRow } from "../../lib/integration-clients";
import { AccessCell, ConnectionsCell, DefaultInCell } from "./client-cells";
import {
  AccountCell,
  ConnectionActionsCell,
  SharingCell,
  StatusCell,
} from "./integration-connection-cells";

// ─────────────────────────────────────────────
// OAuth clients
// ─────────────────────────────────────────────

/**
 * The OAuth client column set: which client, which space it lives in, where it serves, where it is
 * the default, how many connections it minted, and what may be done to it.
 *
 * ONE table (`lib/integration-clients.ts` merges the space's and the organization's lists): a
 * client appears once. Defaults are chosen in the fields above the table, never from a row. What a
 * row offers is the server's verdict for the caller, the client's `actions`: an adopted platform
 * client has nothing to edit, an auto-provisioned one is only deleted, by an org administrator.
 */
export function useIntegrationClientColumns({
  homed,
  pendingClientRef,
  onEdit,
  onManageAccess,
  onDelete,
}: {
  /**
   * The integration has a home (any but a platform integration): an empty access serves it.
   * `undefined` while the library loads.
   */
  homed: boolean | undefined;
  /** The row with a write in flight — only that row shows pending. */
  pendingClientRef: string | null;
  onEdit: (row: ClientRow) => void;
  onManageAccess: (row: ClientRow) => void;
  onDelete: (row: ClientRow) => void;
}): DataColumn<ClientRow>[] {
  const { t } = useTranslation("settings");
  const workingSpaceId = useCurrentSpaceId();

  return [
    {
      id: "client",
      header: t("oauthClients.clientIdColumn"),
      width: 200,
      elastic: true,
      cell: ({ client }) => {
        const name = clientDisplayName(client);
        return (
          <span className="flex min-w-0 items-center gap-2">
            <CellText title={name} className="min-w-0 text-sm">
              {name}
            </CellText>
            {client.system_client_ref !== null && (
              <Badge variant="secondary" className="shrink-0">
                {t("integration.clients.platformBadge")}
              </Badge>
            )}
            {!client.available && (
              <>
                <Badge
                  variant="failed"
                  className="shrink-0"
                  data-testid={`oauth-client-unavailable-${client.client_ref}`}
                >
                  {t("integration.clients.unavailable")}
                </Badge>
                <InfoTip>{t("integration.clients.unavailableHint")}</InfoTip>
              </>
            )}
            {client.last_refresh_error !== null && (
              <>
                <Badge
                  variant="warning"
                  className="shrink-0"
                  data-testid={`oauth-client-refresh-error-${client.client_ref}`}
                >
                  {t("integration.clients.refreshError", { code: client.last_refresh_error })}
                </Badge>
                <InfoTip>
                  {t("integration.clients.refreshErrorHint", {
                    code: client.last_refresh_error,
                    date: formatDateField(client.last_refresh_error_at, "datetime"),
                  })}
                </InfoTip>
              </>
            )}
          </span>
        );
      },
    },
    {
      id: "access",
      header: t("integration.clients.col.access"),
      width: 190,
      cell: (row) => <AccessCell row={row} homed={homed} />,
    },
    {
      id: "defaultIn",
      header: t("integration.clients.col.defaultIn"),
      width: 180,
      elastic: true,
      cell: (row) => (
        <DefaultInCell
          badges={defaultBadges(row, workingSpaceId)}
          clientRef={row.client.client_ref}
        />
      ),
    },
    {
      id: "connections",
      header: t("integration.clients.col.connections"),
      width: 150,
      cell: (row) => <ConnectionsCell row={row} />,
    },
    rowActionsColumn((row) => {
      const { client } = row;
      return (
        <TableRowActions
          menuLabel={t("providers.moreActions", { name: clientDisplayName(client) })}
          isPending={pendingClientRef === client.client_ref}
          actions={[
            {
              id: "edit",
              label: t("integration.oauthClient.btnEdit"),
              icon: Pencil,
              onSelect: () => onEdit(row),
              hidden: !client.allowed_actions.includes("edit"),
              testId: `oauth-client-edit-${client.client_ref}`,
            },
            {
              id: "access",
              label: t("packages.access"),
              icon: Share2,
              onSelect: () => onManageAccess(row),
              hidden: !client.allowed_actions.includes("manage_access"),
              testId: `oauth-client-manage-access-${client.client_ref}`,
            },
            {
              id: "delete",
              label: t("integration.oauthClient.btnDelete"),
              icon: Trash2,
              onSelect: () => onDelete(row),
              disabled: pendingClientRef === client.client_ref,
              reason: client.default_in_use
                ? t("integration.clients.orgDefault.deleteLocked")
                : undefined,
              destructive: true,
              // The server drops `delete` while the default is in use; whoever governs the client
              // (`manage_access` is the same governance) sees why.
              hidden: !(
                client.allowed_actions.includes("delete") ||
                (client.default_in_use && client.allowed_actions.includes("manage_access"))
              ),
              testId: `oauth-client-delete-${client.client_ref}`,
            },
          ]}
        />
      );
    }),
  ];
}

// ─────────────────────────────────────────────
// Connected accounts
// ─────────────────────────────────────────────

/**
 * The connected-account column set.
 *
 * Ownership decides most of this table, which is why it is an argument rather
 * than a hook call: the list returns org-shared rows owned by OTHER members,
 * and delete, share and reconnect are all owner-only server-side. A control
 * drawn for a row the caller does not own is a button that answers 403.
 *
 * The widths are written so that the whole set holds in 60rem and a 1440px
 * page needs no sideways scroll.
 */
export function useConnectionColumns({
  packageId,
  manifestOf,
  userId,
  isAdminOf,
  authForConnection,
  methodLabel,
  spanning,
}: {
  packageId: string;
  /** Names the granted scopes by each auth's `scope_catalog`, as the row's space reads it. */
  manifestOf: (connection: ConnectionRow) => IntegrationManifestView;
  userId: string | undefined;
  /** Whether the reader configures the integration in the row's space. */
  isAdminOf: (connection: ConnectionRow) => boolean;
  /** The row's own authentication: renew and the scope names resolve against it. */
  authForConnection: (connection: ConnectionRow) => ConnectionAuthContext;
  /** Names each row's authentication: the table mixes every method of the integration. */
  methodLabel: (connection: ConnectionRow) => string;
  /** The list spans the reader's spaces: each row names the spaces it is listed in. */
  spanning: boolean;
}): DataColumn<ConnectionRow>[] {
  const { t } = useTranslation("settings");
  // The row whose name is in edit: « Rename » is in one column, the name in another.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const spaceColumn = useRowSpacesColumn<ConnectionRow>(spanning, (c) => c.rowSpaceIds);
  return [
    {
      id: "account",
      header: t("account.sectionAccount"),
      width: 100,
      elastic: true,
      cell: (c) => (
        <AccountCell
          connection={c}
          packageId={packageId}
          isAdmin={isAdminOf(c)}
          renaming={renamingId === c.id}
          onRenamingChange={(renaming) => setRenamingId(renaming ? c.id : null)}
        />
      ),
    },
    {
      id: "method",
      header: t("integration.presentation.method"),
      width: 84,
      elastic: true,
      cell: (c) => <CellText title={methodLabel(c)}>{methodLabel(c)}</CellText>,
    },
    ...spaceColumn,
    {
      id: "status",
      header: t("proxies.col.status"),
      width: 104,
      elastic: true,
      cell: (c) => <StatusCell connection={c} />,
    },
    {
      id: "owner",
      header: t("integration.connection.col.owner"),
      width: 88,
      elastic: true,
      cell: (c) => {
        const owner = c.owner_name ?? t("integration.connection.ownerUnknown");
        return <CellText title={owner}>{owner}</CellText>;
      },
    },
    {
      id: "scopes",
      header: t("roles.permissionsLabel"),
      width: 80,
      elastic: true,
      cell: (c) =>
        c.scopes_granted.length > 0 ? (
          <ScopeSummaryText
            manifest={manifestOf(c)}
            authKey={authForConnection(c).authKey}
            scopes={c.scopes_granted}
            className="text-muted-foreground block truncate text-[0.65rem]"
          />
        ) : (
          <CellEmpty />
        ),
    },
    {
      id: "connected",
      header: t("connections.connectedLabel"),
      width: 76,
      elastic: true,
      align: "end",
      cell: (c) => {
        const at = c.reconnected_at ?? c.createdAt;
        return (
          <CellRelativeTime
            value={at}
            title={t(c.reconnected_at ? "connections.reconnectedOn" : "connections.connectedOn", {
              date: formatDateField(at, "datetime"),
            })}
          />
        );
      },
    },
    {
      id: "lastUsed",
      header: t("integration.connection.col.lastUsed"),
      width: 92,
      elastic: true,
      align: "end",
      // Absent: the reader may not see this row's journal. Null: nothing was ever journaled.
      cell: (c) =>
        c.lastUsedAt === undefined ? (
          <CellEmpty />
        ) : c.lastUsedAt === null ? (
          <CellText title={t("connections.neverUsed")}>
            {t("integration.connection.neverUsedShort")}
          </CellText>
        ) : (
          <CellRelativeTime value={c.lastUsedAt} />
        ),
    },
    {
      id: "expires",
      header: t("apiKeys.expirationColumn"),
      width: 84,
      align: "end",
      cell: (c) => <CellDate value={c.expiresAt} granularity="date" />,
    },
    {
      id: "shared",
      header: t("integration.connection.col.shared"),
      width: 184,
      // Share controls: the column scrolls into reach rather than waiting for room.
      control: true,
      cell: (c) => <SharingCell connection={c} packageId={packageId} isAdmin={isAdminOf(c)} />,
    },
    rowActionsColumn((c) => (
      <ConnectionActionsCell
        connection={c}
        packageId={packageId}
        {...authForConnection(c)}
        isOwn={isConnectionOwnedBy(c, userId)}
        isAdmin={isAdminOf(c)}
        renaming={renamingId === c.id}
        onRename={() => setRenamingId(c.id)}
      />
    )),
  ];
}
