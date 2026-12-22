// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { DataTable, type DataColumn, type RowBelow } from "./data-table";
import type { RunTableRow } from "./run-columns";
import { RunIdentitySkeleton } from "./loading-skeletons";
import { UnfoldLead } from "./unfold-lead";
import type { NamedRun } from "../hooks/use-run-agent-name";
import { useRunPageLink } from "../hooks/use-run-page-href";
import type { RunUnfolding } from "../hooks/use-unfolded-runs";
import { errorMessage } from "../lib/mutation-error";
import { shownRunNumber } from "../lib/run-title";
import { describeSubRuns } from "../lib/sub-runs";

export function RunsTable({
  runs,
  columns,
  agentName,
  unfolding,
  isLoading,
  isError,
  error,
  empty,
  banner,
}: {
  runs: EnrichedRun[];
  /** From `useRunColumns`, minus whatever the reader hid. */
  columns: DataColumn<RunTableRow>[];
  agentName: (run: NamedRun) => string;
  /** The runs are roots, and unfold — see `use-unfolded-runs.ts`. */
  unfolding?: RunUnfolding;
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
  const { t } = useTranslation(["agents", "common"]);
  const runHref = useRunPageLink();

  const rows = runs.flatMap((run): RunTableRow[] => [
    { sub: false, run },
    ...(unfolding?.below(run).rows.map((row) => ({ sub: true as const, ...row })) ?? []),
  ]);

  const rowBelow = (row: RunTableRow): RowBelow | undefined => {
    if (row.sub || !unfolding) return undefined;
    const { loading, failure } = unfolding.below(row.run);
    if (loading > 0) {
      return {
        tone: "muted",
        placeholders: loading,
        lead: <UnfoldLead level={1} />,
        cells: { run: <RunIdentitySkeleton />, trigger: null },
      };
    }
    if (!failure) return undefined;
    return {
      tone: "muted",
      message: (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 text-sm">
          <span>
            {t("runs.subRunsError")} {errorMessage(failure.error)}
          </span>
          <Button variant="link" size="sm" className="h-8 px-0" onClick={failure.retry}>
            {t("common:btn.retry")}
          </Button>
        </div>
      ),
    };
  };

  /** The link's whole name: the level and the sub-runs are drawn, and a label hides what it covers. */
  const rowLabel = (row: RunTableRow) => {
    const number = shownRunNumber(row.run);
    const agent = agentName(row.run);
    return [
      number === null ? agent : t("runs.rowLabel", { number, agent }),
      row.sub && t("runs.rowLevel", { level: row.level }),
      row.run.sub_runs != null && describeSubRuns(row.run.sub_runs, t).sentence,
    ]
      .filter(Boolean)
      .join(", ");
  };

  return (
    <DataTable
      tableId="runs"
      label={t("runs.tableLabel")}
      columns={columns}
      rows={rows}
      isLoading={isLoading}
      // A failed request is NOT an empty list: a 500 on `GET /api/runs` must
      // not read as "Aucun run". The two travel as separate props, so no caller
      // can fold one into the other.
      isError={isError}
      error={error}
      empty={empty}
      banner={banner}
      rowKey={({ run }) => run.id}
      // A run whose page would 404 (a deleted agent's) stays static rather than leading nowhere.
      rowHref={({ run }) => runHref(run)}
      rowLabel={rowLabel}
      rowState={({ run }) => ({ runNumber: run.runNumber })}
      rowTone={(row) => (row.sub ? "muted" : undefined)}
      rowBelow={rowBelow}
    />
  );
}
