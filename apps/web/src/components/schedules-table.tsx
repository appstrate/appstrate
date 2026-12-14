// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Calendar } from "lucide-react";
import type { EnrichedSchedule } from "@appstrate/shared-types";
import { DataTable, type DataColumn } from "./data-table";
import { EmptyState } from "./page-states";
import { scheduleRest } from "../lib/addresses";
import { useSpaceLink } from "../hooks/use-current-space";
import { useStudioPath } from "../hooks/use-scope";

export function SchedulesTable({
  schedules,
  columns,
  isLoading,
  isError,
  error,
  empty,
}: {
  schedules: EnrichedSchedule[];
  /** From {@link useScheduleColumns}, minus whatever the reader hid. */
  columns: DataColumn<EnrichedSchedule>[];
  isLoading?: boolean;
  isError?: boolean;
  /** The failure, said the way the caller words it; the table has a default. */
  error?: React.ReactNode;
  empty?: React.ReactNode;
}) {
  const { t } = useTranslation(["settings", "agents", "common"]);
  const linkInSpace = useSpaceLink();
  const studio = useStudioPath();

  return (
    <DataTable
      tableId="schedules"
      label={t("schedules.tableLabel")}
      columns={columns}
      rows={schedules}
      isLoading={isLoading}
      isError={isError}
      error={error}
      empty={empty ?? <EmptyState message={t("schedules.empty")} icon={Calendar} compact />}
      rowKey={(schedule) => schedule.id}
      rowHref={(schedule) => linkInSpace(studio(scheduleRest(schedule.id)), schedule.spaceId)}
      rowLabel={(schedule) => schedule.name || t("schedule.unnamed", { ns: "agents" })}
    />
  );
}
