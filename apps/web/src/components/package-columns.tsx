// SPDX-License-Identifier: Apache-2.0

/**
 * The packages column set — agents, skills and MCP servers, which are the
 * same catalogue rendered three times.
 *
 * The index pages draw cards; the table serves the catalogue's management view and the
 * "used by" panel, where you scan twenty packages down a column. It reads the same
 * {@link CardItem} the cards do.
 */

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import type { DataColumn } from "./data-table";
import { RunStatusBadge } from "./status-badge";
import { RunAgentButton } from "./run-agent-button";
import { PackageIcon } from "./package-icon";
import { useCatalogueOriginColumn } from "./catalogue-columns";
import { CountBadge } from "./count-badge";
import { rowActionsColumn } from "./row-actions-column";
import { PackageSharedFrom } from "./package-shared-from";
import { usePackageSpaceColumn } from "./space-column";
import { CellEmpty, CellPlaceholder, CellText } from "./table-cells";
import { useOrg } from "../hooks/use-org";
import type { CardItem } from "../lib/package-card-item";
import { IntegrationLogoStack } from "@appstrate/ui/components/integration-logo-stack";

/** The package identity shared by the index, usage and catalogue tables. */
export function usePackageNameColumn(holds?: PackageType): DataColumn<CardItem> {
  const { t } = useTranslation(["agents", "common"]);
  return {
    id: "name",
    header: t("list.column.name"),
    width: 188,
    elastic: true,
    // An agent's tile, an integration's logo (`sm`), no icon otherwise; always two lines.
    placeholder: (
      <CellPlaceholder
        icon={
          holds === "agent"
            ? "size-8 rounded-md"
            : holds === "integration"
              ? "size-7 rounded-md"
              : undefined
        }
        twoLines
      />
    ),
    cell: (item) => (
      <div className="flex min-w-0 items-center gap-3">
        {item.identity && (
          <PackageIcon
            type="agent"
            id={item.id}
            name={item.displayName}
            icon={item.identity.icon}
            color={item.identity.color}
            className="size-8 rounded-md"
          />
        )}
        {item.type === "integration" && (
          <PackageIcon type="integration" icon={item.logo} size="sm" />
        )}
        <div className="flex min-w-0 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium">{item.displayName}</span>
            <PackageSharedFrom homeSpaceId={item.homeSpaceId} system={item.source === "system"} />
            <CountBadge
              count={item.unreadCount ?? 0}
              label={t("dashboard.unreadRuns", { count: item.unreadCount ?? 0 })}
              className="relative z-10 shrink-0"
            />
          </span>
          {/* Second line: the description, else the id. When the name line already
              is the id (no display_name), a dash keeps the row height. */}
          {item.description ? (
            <CellText>{item.description}</CellText>
          ) : item.displayName !== item.id ? (
            <CellText mono title={item.id}>
              {item.id}
            </CellText>
          ) : (
            <CellText>
              <CellEmpty />
            </CellText>
          )}
        </div>
      </div>
    ),
  };
}

/**
 * Only agents have integrations, a run state and a run action, which runs in one of the row's spaces.
 * `spanning`: an index across spaces, each row naming its spaces.
 */
export function usePackageColumns(holds: PackageType, spanning = false): DataColumn<CardItem>[] {
  const { t } = useTranslation(["agents", "common"]);
  const name = usePackageNameColumn(holds);
  const spaceColumn = usePackageSpaceColumn<CardItem>(spanning, (item) => item);
  const runnable = holds === "agent";
  const origin = useCatalogueOriginColumn<CardItem>(useOrg().currentOrg?.name ?? "");
  const columns: DataColumn<CardItem>[] = [
    name,
    ...spaceColumn,
    origin,
    {
      id: "integrations",
      header: t("list.column.integrations"),
      // Fits the header, which is wider than four logos and a count.
      width: 136,
      cell: (item) =>
        item.integrations?.length ? (
          <IntegrationLogoStack
            integrations={item.integrations}
            inactive={item.inactiveIntegrations}
          />
        ) : (
          <CellEmpty />
        ),
    },
    {
      id: "keywords",
      header: t("manifest.keywords"),
      width: 140,
      elastic: true,
      cell: (item) => {
        const used =
          item.type !== "agent" && item.usedByAgents
            ? t("list.usedByAgents", { count: item.usedByAgents })
            : null;
        const labels = [...(item.keywords ?? []), ...(used ? [used] : [])];
        if (labels.length === 0) return <CellEmpty />;
        return <CellText title={labels.join(", ")}>{labels.join(" · ")}</CellText>;
      },
    },
    {
      id: "state",
      header: t("list.column.state"),
      width: 104,
      // A badge only while a run is in flight, an em dash the rest of the time.
      cell: (item) =>
        item.type === "agent" && !!item.runningRuns && item.runningRuns > 0 ? (
          <RunStatusBadge status="running" compact />
        ) : (
          <CellEmpty />
        ),
    },
    rowActionsColumn((item) =>
      item.type === "agent" ? (
        // Raised above the row's link overlay, or the row would swallow the
        // click and open the agent instead of running it.
        <span className="relative z-10">
          <RunAgentButton
            packageId={item.id}
            spaceIds={item.spaceIds}
            displayName={item.displayName}
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-primary desktop-pointer:size-7"
          />
        </span>
      ) : null,
    ),
  ];

  return runnable
    ? columns
    : columns.filter((c) => c.id !== "integrations" && c.id !== "state" && c.id !== "actions");
}
