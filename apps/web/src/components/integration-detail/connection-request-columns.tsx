// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellDate, CellEmpty, CellText } from "../table-cells";
import type {
  ConnectionRequest,
  ConnectionRequestRecipient,
} from "../../hooks/use-connection-requests";

const STATUS_BADGE = {
  pending: { variant: "pending", label: "integration.connectionRequests.status.pending" },
  fulfilled: { variant: "success", label: "integration.connectionRequests.status.fulfilled" },
  declined: { variant: "failed", label: "integration.connectionRequests.status.declined" },
} as const satisfies Record<
  ConnectionRequestRecipient["status"],
  { variant: "pending" | "success" | "failed"; label: string }
>;

/** One recipient: their name and where their answer stands. */
function RecipientStatus({ recipient }: { recipient: ConnectionRequestRecipient }) {
  const { t } = useTranslation("settings");
  const badge = STATUS_BADGE[recipient.status];
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className="relative z-10 truncate text-sm" title={recipient.email}>
        {recipient.name || recipient.email}
      </span>
      <Badge variant={badge.variant} data-testid={`connection-request-status-${recipient.user_id}`}>
        {t(badge.label)}
      </Badge>
    </span>
  );
}

/**
 * The connection request column set: the permission set (over its auth when the integration has
 * several), each recipient with their status, who asked, when, and the row's menu when the reader
 * may cancel.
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
  /** The row with a cancellation in flight. */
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
            label: t("integration.connectionRequests.cancel"),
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
