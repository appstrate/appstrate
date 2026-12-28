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
import { cn } from "@appstrate/ui/cn";
import type { PackageType } from "@appstrate/core/validation";
import type { DataColumn } from "./data-table";
import { RunStatusBadge } from "./status-badge";
import { buttonVariants } from "@appstrate/ui/components/button";
import { AgentMainButton } from "./agent-main-button";
import { ConversationBadge } from "./conversation-badge";
import { PackageIcon } from "./package-icon";
import { useCatalogueOriginColumn } from "./catalogue-columns";
import { CountBadge } from "./count-badge";
import { rowActionsColumn } from "./row-actions-column";
import { PackageSharedFrom } from "./package-shared-from";
import { PackageSpaces } from "./package-spaces";
import { CellEmpty, CellIdentity, CellPlaceholder } from "./table-cells";
import { useOrg } from "../hooks/use-org";
import type { CardItem } from "../lib/package-card-item";
import { IntegrationLogoStack } from "@appstrate/ui/components/integration-logo-stack";

/**
 * The package identity shared by the index, usage and catalogue tables. Its sub-line describes the
 * package: the description and the keywords, else the id (an identifier, so mono) when the name is
 * not already it, else the dash. `spanning`: the package's spaces end it.
 */
/** The main button's classes, shared by its cell and the box its loading row holds. */
const MAIN_BUTTON_CLASS = "text-muted-foreground hover:text-primary desktop-pointer:size-7";

export function usePackageNameColumn(holds?: PackageType, spanning = false): DataColumn<CardItem> {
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
    cell: (item) => {
      const described = [item.description, ...(item.keywords ?? [])].filter(Boolean);
      const idAlone = described.length === 0 && item.displayName !== item.id;
      return (
        <CellIdentity
          media={
            item.identity ? (
              <PackageIcon
                type="agent"
                id={item.id}
                name={item.displayName}
                icon={item.identity.icon}
                color={item.identity.color}
                className="size-8 rounded-md"
              />
            ) : item.type === "integration" ? (
              <PackageIcon type="integration" icon={item.logo} size="sm" />
            ) : undefined
          }
          name={item.displayName}
          marks={
            <>
              <ConversationBadge mode={item.interactionMode} compact />
              <PackageSharedFrom homeSpaceId={item.homeSpaceId} system={item.source === "system"} />
              <CountBadge
                count={item.unreadCount ?? 0}
                label={t("dashboard.unreadRuns", { count: item.unreadCount ?? 0 })}
                className="relative z-10 shrink-0"
              />
            </>
          }
          detail={idAlone ? [item.id] : described}
          mono={idAlone}
          detailNodes={spanning ? [<PackageSpaces key="spaces" item={item} />] : undefined}
        />
      );
    },
  };
}

/**
 * Only agents have integrations, a run state and a main button, which acts in one of the row's
 * spaces; the other types count the agents using them. `spanning`: an index across spaces, each
 * row naming its spaces on its sub-line.
 */
export function usePackageColumns(holds: PackageType, spanning = false): DataColumn<CardItem>[] {
  const { t } = useTranslation(["agents", "common"]);
  const name = usePackageNameColumn(holds, spanning);
  const origin = useCatalogueOriginColumn<CardItem>(useOrg().currentOrg?.name ?? "");
  if (holds !== "agent") {
    return [
      name,
      origin,
      {
        id: "usedBy",
        header: t("list.column.agents"),
        width: 96,
        align: "end",
        cell: (item) => {
          if (item.usedByAgents === undefined) return <CellEmpty />;
          // Counted over the organization, not the space the list stands in: the hover says so.
          return (
            <span
              className={cn(
                "relative z-10 tabular-nums",
                !item.usedByAgents && "text-muted-foreground",
              )}
              title={t("list.usedByAgents", { count: item.usedByAgents })}
            >
              {item.usedByAgents}
            </span>
          );
        },
      },
    ];
  }
  return [
    name,
    origin,
    {
      id: "integrations",
      header: t("list.column.integrations"),
      // Three logos, a short name and a count; a longer name is cut with an ellipsis.
      width: 176,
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
      id: "state",
      header: t("list.column.state"),
      width: 104,
      // A badge only while a run is in flight, an em dash the rest of the time.
      cell: (item) =>
        !!item.runningRuns && item.runningRuns > 0 ? (
          <RunStatusBadge status="running" compact />
        ) : (
          <CellEmpty />
        ),
    },
    {
      ...rowActionsColumn<CardItem>((item) => (
        // Raised above the row's link overlay, or the row would swallow the
        // click and open the agent's page instead.
        <span className="relative z-10">
          <AgentMainButton
            packageId={item.id}
            spaceIds={item.spaceIds}
            displayName={item.displayName}
            interactionMode={item.interactionMode}
            published={item.published}
            homeSpaceId={item.homeSpaceId}
            variant="ghost"
            size="icon-sm"
            className={MAIN_BUTTON_CLASS}
          />
        </span>
      )),
      // The button's box, held but not drawn: on a touch screen it is taller than the two lines.
      placeholder: (
        <span
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon-sm" }),
            MAIN_BUTTON_CLASS,
            "invisible",
          )}
        />
      ),
    },
  ];
}
