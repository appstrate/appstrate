// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Pencil, Pin, Trash2 } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellText } from "../table-cells";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { pinConnectionEntries, pinConnectionsText } from "../../lib/connection-set";
import type { PinnableConnection } from "./connection-checkbox-list";
import { PinConnectionNames } from "./pin-connection-names";
import type { EditorPin } from "./use-pin-editor";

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
  agentName: (pin: EditorPin) => string;
  /** The connections shared into this space: the ones a pin can name. */
  pinnable: PinnableConnection[];
  /** Undefined until read: an unknown connection is then not yet "unavailable". */
  connections: PinnableConnection[] | undefined;
  /** The connections read is in flight: their cell waits (a failed read says nothing more). */
  connectionsLoading: boolean;
  /** Only the row being deleted shows the spinner. */
  isDeleting: (pin: EditorPin) => boolean;
  /** Undefined while the connections load: the form needs them to tell an unavailable one. */
  onEdit: ((pin: EditorPin) => void) | undefined;
  /** Opens the space's own pin over an inherited one; undefined while the connections load. */
  onOverride: ((pin: EditorPin) => void) | undefined;
  /** Asks to delete: the caller confirms first. */
  onDelete: (pin: EditorPin) => void;
}): DataColumn<EditorPin>[] {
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
        const entries = pinConnectionEntries(
          pin.connection_ids,
          pinnable,
          t("integration.admin.unavailableConnection"),
        );
        return (
          <CellText title={pinConnectionsText(entries)}>
            <PinConnectionNames entries={entries} />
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
    rowActionsColumn((pin: EditorPin) => (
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
