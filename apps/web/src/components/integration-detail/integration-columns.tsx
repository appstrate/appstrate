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
import { ArrowUpFromLine, Pencil, Trash2 } from "lucide-react";
import type { DataColumn } from "../data-table";
import { TableRowActions } from "../table-row-actions";
import { rowActionsColumn } from "../row-actions-column";
import { CellDate, CellEmpty, CellText } from "../table-cells";
import { isConnectionOwnedBy } from "../integration-connect/connection-ownership";
import type { ConnectionAuthContext } from "../../lib/integration-presentation";
import type { IntegrationManifestView } from "../../hooks/use-integrations";
import type { ConnectionRow } from "../../lib/connection-rows";
import { useRowSpacesColumn } from "../space-column";
import { ScopeSummaryText } from "../integration-connect/scope-summary-text";
import { formatDateField } from "../../lib/format-date";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { clientDisplayName, defaultBadges, type ClientRow } from "../../lib/integration-clients";
import { ConnectionsCell, DefaultInCell } from "./client-cells";
import {
  AccountCell,
  ConnectionActionsCell,
  SharingCell,
  StatusCell,
} from "./integration-connection-cells";

// ─────────────────────────────────────────────
// OAuth clients
// ─────────────────────────────────────────────

/** The label key of a client's level; an auto-provisioned client is told apart, at any tier. */
export function clientLevelKey({ client, level }: ClientRow) {
  if (client.auto_provisioned) return "source.autoProvisioned";
  return level === "org" ? "source.org" : "source.space";
}

/**
 * What the caller may do to a client: a space's own one is the space admin's, an organization
 * one the org integrations admin's. An adopted platform client holds no credentials and an
 * auto-provisioned one was minted by the server at connect time: neither has settings an admin
 * could edit (both may be deleted; deleting the auto-provisioned one re-triggers registration).
 *
 * `canDeleteOrgMachineClients` (the caller holds `org-integrations:configure`) is apart from
 * `canManageOrg`, which an auto-provisioned auth never grants (it has no org list to manage):
 * the org's auto-provisioned client of such an auth is still the org admin's to delete.
 */
export function clientDeeds(
  { client, level }: ClientRow,
  canManageOrg: boolean,
  canDeleteOrgMachineClients = false,
) {
  const ownLevel = level === "space" || (level === "org" && canManageOrg);
  const deletable =
    ownLevel || (level === "org" && client.auto_provisioned && canDeleteOrgMachineClients);
  return {
    ownLevel,
    editable: ownLevel && !client.auto_provisioned && client.system_client_ref === null,
    deletable,
  };
}

/**
 * The OAuth client column set: which client, at what level, where it is the default, how many
 * connections it minted, and what may be done to it.
 *
 * ONE table for both tiers (`lib/integration-clients.ts` merges the space's and
 * the organization's lists): a client appears once. Defaults are chosen in the two fields above the
 * table, never from a row.
 *
 * What a row offers follows its level: a space's own client can be edited,
 * shared with the organization or deleted by whoever configures the space; an
 * organization client only by an org integrations admin. An adopted platform client is badged; one
 * the deployment no longer provides is only deleted.
 */
export function useIntegrationClientColumns({
  canManageOrg,
  canDeleteOrgMachineClients,
  pendingClientRef,
  deleteLockReason,
  onEdit,
  onPromote,
  onDelete,
}: {
  /** The caller holds `org-integrations:configure`, on an auth with an org list (not auto-provisioned). */
  canManageOrg: boolean;
  /** The caller holds `org-integrations:configure`: it may delete the org's auto-provisioned client. */
  canDeleteOrgMachineClients: boolean;
  /** The row with a write in flight — only that row shows pending. */
  pendingClientRef: string | null;
  /** Why the server would refuse deleting the row's client (a default another client must replace first). */
  deleteLockReason: (row: ClientRow) => string | undefined;
  onEdit: (row: ClientRow) => void;
  onPromote: (row: ClientRow) => void;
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
          <span className="flex items-center gap-2">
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
      id: "level",
      header: t("integration.clients.col.level"),
      width: 130,
      cell: (row) => <CellText>{t(clientLevelKey(row))}</CellText>,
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
      width: 170,
      cell: (row) => <ConnectionsCell row={row} />,
    },
    rowActionsColumn((row) => {
      const { client, level } = row;
      const { editable, deletable } = clientDeeds(row, canManageOrg, canDeleteOrgMachineClients);
      const promotable =
        level === "space" && !client.auto_provisioned && client.available && canManageOrg;
      return (
        <TableRowActions
          menuLabel={t("providers.moreActions", { name: clientDisplayName(client) })}
          isPending={pendingClientRef === client.client_ref}
          actions={[
            {
              id: "promote",
              label: t("integration.clients.promote.action"),
              icon: ArrowUpFromLine,
              onSelect: () => onPromote(row),
              hidden: !promotable,
              testId: `oauth-client-promote-${client.client_ref}`,
            },
            {
              id: "edit",
              label: t("integration.oauthClient.btnEdit"),
              icon: Pencil,
              onSelect: () => onEdit(row),
              hidden: !editable,
              testId: `oauth-client-edit-${client.client_ref}`,
            },
            {
              id: "delete",
              label: t("integration.oauthClient.btnDelete"),
              icon: Trash2,
              onSelect: () => onDelete(row),
              disabled: pendingClientRef === client.client_ref,
              reason: deleteLockReason(row),
              destructive: true,
              hidden: !deletable,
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
 * The widths are written so that the whole set holds in 56rem and a 1440px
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
      header: t("preferences.sectionAccount"),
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
      id: "expires",
      header: t("apiKeys.expirationColumn"),
      width: 84,
      align: "end",
      cell: (c) => <CellDate value={c.expiresAt} granularity="date" />,
    },
    {
      id: "shared",
      header: t("integration.connection.col.shared"),
      width: 168,
      // Share menus: the column scrolls into reach rather than waiting for room.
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
