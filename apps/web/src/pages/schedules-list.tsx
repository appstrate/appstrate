// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Calendar, Plus } from "lucide-react";
import { useAllSchedules } from "../hooks/use-schedules";
import { useOverviewMode } from "../hooks/use-overview-mode";
import { useSpaceFilter } from "../hooks/use-space-filter";
import { showsTeamEmpty } from "../lib/space-filter";
import { readerFiltered } from "../lib/list-filters";
import { useActingHold, useSpaceAction, type ActingLease } from "../hooks/use-space-action";
import { PageHeader } from "../components/page-header";
import {
  EmptyState,
  EmptyStateAction,
  ErrorState,
  NoMatchState,
  SpaceFilterEmpty,
} from "../components/page-states";
import { SchedulesTable } from "../components/schedules-table";
import { useScheduleColumns } from "../components/schedule-columns";
import { ListFooter, ListToolbar, type FilterSpec } from "../components/list-toolbar";
import { useColumnVisibility } from "../stores/column-visibility-store";
import { useSearchPlaceholder } from "../lib/search-placeholder";
import { useListParams } from "../lib/list-params";
import { matchesSearch } from "../lib/strings";
import { PageActionsMenu } from "../components/page-actions-menu";
import type { MenuAction } from "../lib/menu-action";
import { NewScheduleModal } from "../components/new-schedule-modal";
import { ReadSpaceProvider } from "../hooks/read-space";
import { currentRequestScope } from "../lib/request-scope";

/** The values the state dimension accepts — a URL is user input. */
const STATES = ["enabled", "disabled"] as const;

export function SchedulesListPage() {
  const { t } = useTranslation(["settings", "agents", "common"]);
  // The space the new schedule is created in, once the create action chose it.
  const [newSchedule, setNewSchedule] = useState<{ spaceId: string | null } | null>(null);
  const { on: spanning } = useOverviewMode();
  const { data: schedules, isLoading, isError, error } = useAllSchedules({ spanning });
  const placeholder = useSearchPlaceholder(t("common:nav.schedules"));
  // A schedule is created in one space: in « Tous les espaces », the page's.
  const create = useSpaceAction({ permission: "schedules:write" });

  // The form reads the agents and their settings in that space: under « Tous les espaces » the
  // address names none, the action's target does (`create.run`).
  // The form writes in that space while it is open, and no longer.
  const acting = useActingHold(newSchedule !== null);
  const openNew = (lease: ActingLease) => {
    acting.hold(lease);
    setNewSchedule({ spaceId: currentRequestScope("write").spaceId });
  };
  const createAction: MenuAction = {
    id: "create",
    label: t("schedules.create"),
    icon: Plus,
    onSelect: () => create.run(openNew),
    hidden: !create.offered,
    disabled: !create.ready,
    reason: create.reason,
  };

  const allColumns = useScheduleColumns({ spanning });
  const { columns, menu } = useColumnVisibility("schedules", allColumns);

  // Client-side, and honestly so: `GET /api/schedules` returns the list whole,
  // with no paging and no query parameters, so the box searches every schedule
  // rather than the page on screen — the same test the package lists pass and
  // the run list fails, which is why the run list waited for a `q`.
  //
  // The state still rides in the URL, like the runs page: a filtered list is
  // what people paste to each other, whoever does the filtering.
  const list = useListParams(["state", "space"]);
  const query = list.search;
  const states = list.values("state", STATES);
  const space = useSpaceFilter("schedules", spanning);
  const { rows: inFilteredSpaces, hiddenCount } = space.narrow(schedules ?? [], (schedule) => [
    schedule.spaceId,
  ]);
  const shown = inFilteredSpaces.filter((schedule) => {
    const enabled = schedule.enabled ?? true;
    const key = enabled ? "enabled" : "disabled";
    if (states.length > 0 && !states.includes(key)) return false;
    return matchesSearch(query, [schedule.name, schedule.agent_name]);
  });

  const filters: FilterSpec[] = [
    ...(space.filter ? [space.filter] : []),
    {
      id: "state",
      label: t("providers.col.state"),
      values: states,
      onChange: list.setValues("state"),
      options: [
        { value: "enabled", label: t("schedule.statusActive", { ns: "agents" }) },
        { value: "disabled", label: t("schedule.statusDisabled", { ns: "agents" }) },
      ],
    },
  ];
  const filtering = query.trim() !== "" || readerFiltered(filters);
  const emptyBody = showsTeamEmpty({
    readerFiltered: filtering,
    hiddenCount,
  }) ? (
    <SpaceFilterEmpty message={t("common:spaceFilter.empty.schedules")} showAll={space.showAll} />
  ) : filtering ? (
    <NoMatchState message={t("schedules.noMatch")} onReset={list.reset} />
  ) : (
    <EmptyState
      message={spanning ? t("schedules.emptyAcross") : t("schedules.empty")}
      hint={spanning ? undefined : t("schedules.emptyHint")}
      icon={Calendar}
      compact
    >
      <EmptyStateAction action={createAction} />
    </EmptyState>
  );

  return (
    <div>
      <PageHeader
        title={t("common:nav.schedules")}
        variant="collection"
        breadcrumbs={[{ label: t("common:nav.schedules") }]}
        actions={<PageActionsMenu inPageSpace="primary" primary={createAction} />}
      />

      <ListToolbar
        search={{ value: query, onChange: list.setSearch, placeholder }}
        filters={filters}
        onReset={list.reset}
        columns={menu}
      />

      <SchedulesTable
        schedules={shown}
        columns={columns}
        isLoading={isLoading}
        isError={isError}
        error={<ErrorState error={error} compact />}
        // A list nobody filtered and a filter that matched nothing are two
        // different sentences. The bar stays in either case.
        empty={emptyBody}
      />
      <ListFooter
        count={isLoading || isError ? undefined : t("schedules.count", { count: shown.length })}
      />
      {newSchedule && (
        <ReadSpaceProvider spaceId={newSchedule.spaceId}>
          <NewScheduleModal onClose={() => setNewSchedule(null)} />
        </ReadSpaceProvider>
      )}
    </div>
  );
}
