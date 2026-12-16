// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RunList } from "./run-list";
import { ListToolbar, type FilterSpec } from "./list-toolbar";
import { NoMatchState } from "./page-states";
import { useLocalListParams, type ListState } from "../lib/list-params";
import { useRunStatusFilter } from "../hooks/use-run-status-filter";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { useAdmittingSpaces, useSpansSpaces } from "../hooks/use-spans-spaces";
import { useRunFacets } from "../hooks/use-run-facets";
import { usePermissions } from "../hooks/use-permissions";
import { readerFiltered } from "../lib/list-filters";

/** One agent's runs (its name is the page's), or one schedule's (named once for every row). */
type RunScope = { packageId: string } | { scheduleId: string; agentName: string };

/**
 * The runs of one agent or one schedule, in a detail panel: the same columns,
 * page size and count as the runs page, with search and status filter held by
 * the panel itself. A filtered list that finds nothing offers to clear the
 * filters rather than the panel's own empty state. An agent's runs also narrow to the reader's
 * own, to a period and to the unread ones, as on the runs page; a schedule's endpoint takes only
 * status and search. In « Tous les espaces » an agent's runs are those of every space the reader
 * reaches, each row naming its space, as on the runs page; a schedule's stay its space's.
 */
export function ScopedRunList({
  scope,
  list: panelList,
  banner,
  emptyState,
}: {
  scope: RunScope;
  list?: ListState;
  /** Row above the first page, and above `emptyState`; shown only while nothing is filtered. */
  banner?: ReactNode;
  /** The panel's empty state when nothing is filtered. */
  emptyState: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const local = useLocalListParams();
  const list = panelList ?? local;
  const { statuses, filter: statusFilter } = useRunStatusFilter(list);
  const searchPlaceholder = useSearchPlaceholder(t("common:nav.runs"));
  const spanning = useSpansSpaces();
  const runSpaces = useAdmittingSpaces("runs");
  const { can } = usePermissions();
  const ofAgent = "packageId" in scope;
  // Across spaces, « Mes runs » narrows as soon as one reached space shows others' runs.
  const canSeeEveryRun = spanning
    ? runSpaces.some((space) => space.permissions.includes("runs:read-all"))
    : can("runs:read-all");
  const facets = useRunFacets(list, { canSeeEveryRun });
  const filters: FilterSpec[] = ofAgent
    ? [
        ...(facets.filters.scope ? [facets.filters.scope] : []),
        statusFilter,
        facets.filters.period,
        facets.filters.read,
      ]
    : [statusFilter];
  const filtered = !!list.search || readerFiltered(filters);

  return (
    <RunList
      {...("packageId" in scope
        ? { packageId: scope.packageId, spanning }
        : { scheduleId: scope.scheduleId, fixedAgentName: scope.agentName })}
      status={statuses}
      search={list.search}
      {...(ofAgent && { user: facets.user, period: facets.period, unread: facets.unread })}
      toolbar={({ columns }) => (
        <ListToolbar
          columns={columns}
          search={{
            value: list.search,
            onChange: list.setSearch,
            placeholder: searchPlaceholder,
          }}
          filters={filters}
          onReset={list.reset}
        />
      )}
      banner={filtered ? null : banner}
      emptyState={
        filtered ? (
          <NoMatchState message={t("runs.emptyFiltered")} onReset={list.reset} />
        ) : (
          <>
            {banner}
            {emptyState}
          </>
        )
      }
    />
  );
}
