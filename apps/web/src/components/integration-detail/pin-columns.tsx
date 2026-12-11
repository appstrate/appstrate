// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Pencil, Pin, Trash2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellText } from "../table-cells";
import type { IntegrationConnection, IntegrationPin } from "@appstrate/shared-types";
import { connectionOptionLabel } from "../../lib/connection-set";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";

/**
 * The pins table: read-only cells, every change through the row's « … » menu. A pin inherited from
 * the organization is marked so, and only replaced by the space's own (`onOverride`).
 */
export function usePinColumns({
  agentName,
  pinnable,
  connections,
  connectionsLoading,
  isDeleting,
  onEdit,
  onOverride,
  onDelete,
}: {
  agentName: (pin: IntegrationPin) => string;
  /** The connections shared into this space: the ones a pin can name. */
  pinnable: IntegrationConnection[];
  /** Undefined until read: an unknown connection is then not yet "unavailable". */
  connections: IntegrationConnection[] | undefined;
  /** The connections read is in flight: their cell waits (a failed read says nothing more). */
  connectionsLoading: boolean;
  /** Only the row being deleted shows the spinner. */
  isDeleting: (pin: IntegrationPin) => boolean;
  /** Undefined while the connections load: the form needs them to tell an unavailable one. */
  onEdit: ((pin: IntegrationPin) => void) | undefined;
  /** Opens the space's own pin over an inherited one; undefined while the connections load. */
  onOverride: ((pin: IntegrationPin) => void) | undefined;
  /** Asks to delete: the caller confirms first. */
  onDelete: (pin: IntegrationPin) => void;
}): DataColumn<IntegrationPin>[] {
  const { t } = useTranslation(["settings", "common", "agents"]);

  return [
    {
      id: "agent",
      header: t("integration.admin.pinManagement.colAgent"),
      width: 120,
      elastic: true,
      cell: (pin) => (
        <span className="flex min-w-0 items-center gap-1.5">
          <CellText strong title={agentName(pin)}>
            {agentName(pin)}
          </CellText>
          {pin.level === "organization" && (
            <Badge
              variant="secondary"
              className="shrink-0"
              data-testid={`pin-inherited-${pin.agent_package_id}`}
            >
              {t("integration.admin.pinManagement.inherited")}
            </Badge>
          )}
        </span>
      ),
    },
    {
      id: "connections",
      header: t("integration.admin.pinManagement.colConnections"),
      width: 140,
      elastic: true,
      cell: (pin) => {
        if (pin.connection_ids.length === 0) {
          return <CellText>{t("integration.admin.pinManagement.noConnection")}</CellText>;
        }
        // An unknown connection is not yet "unavailable" while they load: the cell waits.
        if (connections === undefined) {
          return connectionsLoading ? <Skeleton className="h-4 w-24" /> : <CellText>—</CellText>;
        }
        const entries = pin.connection_ids.flatMap((id) => {
          const connection = pinnable.find((c) => c.id === id);
          if (connection) return [{ id, label: connectionOptionLabel(connection), missing: false }];
          return [{ id, label: t("integration.admin.unavailableConnection"), missing: true }];
        });
        return (
          <CellText title={entries.map((e) => e.label).join(" · ")}>
            {entries.map((entry, i) => (
              <span key={entry.id}>
                {i > 0 && " · "}
                {/* No longer shared or deleted: every run of this agent is refused. */}
                {entry.missing ? <span className="text-warning">{entry.label}</span> : entry.label}
              </span>
            ))}
          </CellText>
        );
      },
    },
    {
      id: "mode",
      header: t("integration.admin.pinManagement.colMode"),
      width: 200,
      elastic: true,
      cell: (pin) => <CellText>{t(PIN_MODE_KEYS[pinMode(pin)])}</CellText>,
    },
    rowActionsColumn((pin: IntegrationPin) => (
      <TableRowActions
        menuLabel={t("integration.admin.pinManagement.rowActions", { agent: agentName(pin) })}
        isPending={isDeleting(pin)}
        actions={
          pin.level === "organization"
            ? [
                {
                  id: "override",
                  label: t("detail.connectionsTable.imposeConnections", { ns: "agents" }),
                  icon: Pin,
                  onSelect: onOverride ? () => onOverride(pin) : undefined,
                  disabled: onOverride === undefined,
                  testId: `pin-override-${pin.agent_package_id}`,
                },
              ]
            : [
                {
                  id: "edit",
                  label: t("btn.edit", { ns: "common" }),
                  icon: Pencil,
                  onSelect: onEdit ? () => onEdit(pin) : undefined,
                  disabled: onEdit === undefined,
                  testId: `pin-edit-${pin.agent_package_id}`,
                },
                {
                  id: "delete",
                  label: t("btn.remove", { ns: "common" }),
                  icon: Trash2,
                  onSelect: () => onDelete(pin),
                  destructive: true,
                  testId: `pin-delete-${pin.agent_package_id}`,
                },
              ]
        }
      />
    )),
  ];
}
