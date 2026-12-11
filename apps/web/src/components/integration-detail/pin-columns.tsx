// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellText } from "../table-cells";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { pinConnectionEntries, pinConnectionsText } from "../../lib/connection-set";
import type { IntegrationPin } from "@appstrate/shared-types";
import { PinConnectionNames } from "./pin-connection-names";
import { InheritedBadge } from "./inherited-badge";
import { isInherited, pinRowActions } from "../package-detail/pin-row-actions";
import { OrganizationPinNote } from "../package-detail/organization-pin";
import type { PinEditor } from "./use-pin-editor";

/**
 * The pins table: read-only cells, every change through the row's « … » menu (`pinRowActions`, the
 * agent's Connexions rows' too). A pin inherited from the organization is marked so; a team
 * space's own says the organization's under the agent, with « Rétablir ».
 */
export function usePinColumns(
  editor: Pick<
    PinEditor,
    | "level"
    | "agentName"
    | "pinnable"
    | "connections"
    | "connectionsLoading"
    | "isDeleting"
    | "edit"
    | "add"
    | "override"
    | "remove"
    | "removal"
    | "organizationPinOf"
    | "reset"
  >,
): DataColumn<IntegrationPin>[] {
  const { t } = useTranslation("settings");
  const { connections, connectionsLoading, pinnable, isDeleting } = editor;
  const agentName = (pin: IntegrationPin) => editor.agentName(pin.agent_package_id);

  return [
    {
      id: "agent",
      header: t("integration.admin.pinManagement.colAgent"),
      width: 120,
      elastic: true,
      cell: (pin) => (
        <span className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <CellText strong title={agentName(pin)}>
              {agentName(pin)}
            </CellText>
            {isInherited(pin, editor.level) && (
              <InheritedBadge testId={`pin-inherited-${pin.agent_package_id}`} />
            )}
          </span>
          {editor.organizationPinOf(pin).kind !== "none" && (
            <span className="text-muted-foreground text-xs">
              <OrganizationPinNote editor={editor} pin={pin} />
            </span>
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
    rowActionsColumn((pin: IntegrationPin) => (
      <TableRowActions
        menuLabel={t("integration.admin.pinManagement.rowActions", { agent: agentName(pin) })}
        isPending={isDeleting(pin)}
        actions={pinRowActions({
          t,
          testKey: pin.agent_package_id,
          agentPackageId: pin.agent_package_id,
          pin,
          agentActive: pin.agent_active,
          editor,
        })}
      />
    )),
  ];
}
