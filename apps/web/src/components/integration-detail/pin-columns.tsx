// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { DataColumn } from "../data-table";
import { rowActionsColumn } from "../row-actions-column";
import { TableRowActions } from "../table-row-actions";
import { CellText } from "../table-cells";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { pinConnectionEntries, pinConnectionsText } from "../../lib/connection-set";
import type { IntegrationConnection, IntegrationPin } from "@appstrate/shared-types";
import { PinConnectionNames } from "./pin-connection-names";
import { InheritedPinBadge } from "./inherited-pin-badge";
import { pinRowActions } from "../package-detail/pin-row-actions";
import type { PinEditor } from "./use-pin-editor";

/**
 * The pins table: read-only cells, every change through the row's « … » menu (`pinRowActions`, the
 * agent's Connexions rows' too). A pin inherited from the organization is marked so.
 */
export function usePinColumns({
  agentName,
  pinnable,
  connections,
  connectionsLoading,
  isDeleting,
  editor,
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
  /** Each row's actions: deleting only asks, the caller confirms first. */
  editor: Pick<PinEditor, "level" | "edit" | "add" | "override" | "remove">;
}): DataColumn<IntegrationPin>[] {
  const { t } = useTranslation("settings");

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
          <InheritedPinBadge pin={pin} level={editor.level} testKey={pin.agent_package_id} />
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
