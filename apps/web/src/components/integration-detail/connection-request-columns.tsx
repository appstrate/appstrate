// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellDate, CellEmpty, CellText } from "../table-cells";
import type { ConnectionRequest } from "../../hooks/use-connection-requests";
import { RecipientStatus } from "./recipient-status";

/**
 * The connection request column set: the permission set (over its auth when the integration has
 * several), each recipient with their status, who asked, when, and the row's menu when the reader
 * may withdraw.
 */
export function useConnectionRequestColumns({
  authLabel,
  canCancel,
  pendingId,
  onCancel,
}: {
  /** The label of an auth under the set's name; `undefined` when the integration has one auth. */
  authLabel: (authKey: string) => string | undefined;
  canCancel: boolean;
  /** The row with a withdrawal in flight. */
  pendingId: string | null;
  onCancel: (request: ConnectionRequest) => void;
}): DataColumn<ConnectionRequest>[] {
  const { t } = useTranslation("settings");
  const columns: DataColumn<ConnectionRequest>[] = [
    {
      id: "set",
      header: t("integration.connectionRequests.set"),
      width: 180,
      elastic: true,
      cell: (request) => {
        const auth = authLabel(request.auth_key);
        return (
          <div className="min-w-0">
            <CellText strong title={request.scope_set.name}>
              {request.scope_set.name}
            </CellText>
            {auth && <CellText title={auth}>{auth}</CellText>}
          </div>
        );
      },
    },
    {
      id: "recipients",
      header: t("integration.connectionRequests.recipients"),
      width: 280,
      elastic: true,
      cell: (request) => (
        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
          {request.recipients.map((recipient) => (
            <RecipientStatus key={recipient.user_id} recipient={recipient} />
          ))}
        </div>
      ),
    },
    {
      id: "requestedBy",
      header: t("integration.connectionRequests.requestedBy"),
      width: 160,
      cell: (request) =>
        request.created_by_name ? (
          <CellText title={request.created_by_name}>{request.created_by_name}</CellText>
        ) : (
          <CellEmpty />
        ),
    },
    {
      id: "date",
      header: t("integration.connectionRequests.date"),
      width: 140,
      align: "end",
      cell: (request) => <CellDate value={request.createdAt} />,
    },
  ];
  if (!canCancel) return columns;
  return [
    ...columns,
    rowActionsColumn((request) => (
      <TableRowActions
        menuLabel={t("providers.moreActions", { name: request.scope_set.name })}
        isPending={pendingId === request.id}
        actions={[
          {
            id: "cancel",
            label: t("integration.connectionRequests.withdraw"),
            icon: Trash2,
            onSelect: () => onCancel(request),
            destructive: true,
            testId: `connection-request-cancel-${request.id}`,
          },
        ]}
      />
    )),
  ];
}
