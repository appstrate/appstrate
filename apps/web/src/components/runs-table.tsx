// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { DataTable, type DataColumn } from "./data-table";
import { useRunPageLink } from "../hooks/use-run-page-href";

export function RunsTable({
  runs,
  columns,
  agentName,
  isLoading,
  isError,
  error,
  empty,
  banner,
}: {
  runs: EnrichedRun[];
  /** From {@link useRunColumns}, minus whatever the reader hid. */
  columns: DataColumn<EnrichedRun>[];
  agentName: (run: EnrichedRun) => string;
  isLoading?: boolean;
  /** The request failed — which is not the same thing as an empty list. */
  isError?: boolean;
  /** Says WHY it failed. `DataTable` draws a default when no caller does. */
  error?: ReactNode;
  /** What an empty list says; `RunList` resolves the default. */
  empty: ReactNode;
  /** Pinned above the first row (e.g. a scheduled next run). */
  banner?: ReactNode;
}) {
  const { t } = useTranslation(["agents"]);
  const runHref = useRunPageLink();

  return (
    <DataTable
      tableId="runs"
      label={t("runs.tableLabel")}
      columns={columns}
      rows={runs}
      isLoading={isLoading}
      // A failed request is NOT an empty list: a 500 on `GET /api/runs` must
      // not read as "Aucun run". The two travel as separate props, so no caller
      // can fold one into the other.
      isError={isError}
      error={error}
      empty={empty}
      banner={banner}
      rowKey={(run) => run.id}
      // A run whose page would 404 (a deleted agent's) stays static rather than leading nowhere.
      rowHref={runHref}
      rowLabel={(run) =>
        t("runs.rowLabel", { number: run.runNumber ?? "?", agent: agentName(run) })
      }
      rowState={(run) => ({ runNumber: run.runNumber })}
    />
  );
}
