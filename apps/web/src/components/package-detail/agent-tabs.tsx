// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { usePackageDetail } from "../../hooks/use-packages";
import { MemoryPanel } from "../persistence/memory-panel";
import { useOwnPersonalSpaceId } from "../../hooks/use-spaces";
import { useSchedules } from "../../hooks/use-schedules";
import { schemaHasFileFields } from "@appstrate/core/form";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { ScopedRunList } from "../scoped-run-list";
import { SchedulesTable } from "../schedules-table";
import { useScheduleColumns } from "../schedule-columns";
import { AgentRunButton } from "./agent-run-button";
import { Ban, CalendarClock, Play } from "lucide-react";
import { EmptyState, EmptyStateAction, NoMatchState } from "../page-states";
import { ListToolbar, type FilterSpec } from "../list-toolbar";
import { usePanelListParams } from "../../lib/list-params";
import { AGENT_RUN_PARAMS } from "../../lib/agent-overview";
import { matchesSearch } from "../../lib/strings";
import { deedEntry } from "../space-deed";
import { useScheduleCreation } from "./use-schedule-creation";

export function AgentRunsTab({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "common"]);
  // The overview's counters open this tab already filtered.
  const list = usePanelListParams(AGENT_RUN_PARAMS);
  // An assistant is an agent of its person's own space.
  const { data: detail } = usePackageDetail("agent", packageId);
  const { spaceId: personal } = useOwnPersonalSpaceId();

  return (
    <ScopedRunList
      scope={{ packageId }}
      list={list}
      withMessages={personal !== null && detail?.home_space_id === personal}
      emptyState={
        <EmptyState message={t("detail.emptyRuns")} icon={Play} compact>
          <AgentRunButton packageId={packageId} />
        </EmptyState>
      }
    />
  );
}

/**
 * The agent's schedules: the working space's, or, in « Tous les espaces », every space's the reader
 * reaches, each row naming its space and opening there.
 */
export function AgentSchedulesTab({ packageId }: { packageId: string }) {
  const { t } = useTranslation(["agents", "common"]);
  const { data: detail } = usePackageDetail("agent", packageId);
  const spanning = useSpansSpaces();
  const schedulesQuery = useSchedules(packageId, { spanning });
  const schedules = schedulesQuery.data;
  const list = usePanelListParams({ state: "agentScheduleState", q: "agentScheduleSearch" });
  const states = list.values("state", ["active", "disabled"] as const);
  const columns = useScheduleColumns({ showAgentName: false, spanning });
  const create = useScheduleCreation(packageId, detail);

  if (detail && schemaHasFileFields(detail.input?.schema)) {
    return <EmptyState message={t("schedule.fileInputBlocked")} icon={Ban} compact />;
  }

  const filteredSchedules = (schedules ?? []).filter((schedule) => {
    const state = schedule.enabled ? "active" : "disabled";
    const matchesState = states.length === 0 || states.includes(state);
    return (
      matchesState &&
      matchesSearch(list.search, [schedule.name ?? schedule.id, schedule.cron_expression])
    );
  });
  const filters: FilterSpec[] = [
    {
      id: "state",
      label: t("detail.schedulesTable.filterState"),
      values: states,
      options: [
        { value: "active", label: t("schedule.statusActive") },
        { value: "disabled", label: t("schedule.statusDisabled") },
      ],
      onChange: list.setValues("state"),
    },
  ];

  const hasSchedules = (schedules ?? []).length > 0;

  return (
    <>
      <ListToolbar
        search={{
          value: list.search,
          onChange: list.setSearch,
          placeholder: t("detail.schedulesTable.search"),
        }}
        filters={filters}
        onReset={list.reset}
      />
      <SchedulesTable
        schedules={filteredSchedules}
        columns={columns}
        isLoading={!detail || schedulesQuery.isPending}
        isError={schedulesQuery.isError}
        empty={
          hasSchedules ? (
            <NoMatchState message={t("detail.schedulesTable.noMatch")} onReset={list.reset} />
          ) : (
            <EmptyState message={t("detail.emptySchedule")} icon={CalendarClock} compact>
              <EmptyStateAction
                action={{
                  label: t("schedule.titleNew"),
                  ...deedEntry(create.deed),
                }}
              />
            </EmptyState>
          )
        }
      />
      {create.dialog}
    </>
  );
}

/** The agent's memory: the working space's, or, in « Tous les espaces », every space's the reader reaches. */
export function AgentMemoryTab({ packageId }: { packageId: string }) {
  const list = usePanelListParams({
    type: "agentMemory",
    scope: "agentMemoryScope",
    q: "agentMemorySearch",
  });
  const spanning = useSpansSpaces();
  return <MemoryPanel packageId={packageId} list={list} spanning={spanning} />;
}
