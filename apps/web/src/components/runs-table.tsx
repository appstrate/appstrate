// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { DataTable, type DataColumn, type RowBelow } from "./data-table";
import type { RunTableRow } from "./run-columns";
import { RUN_ROW_MEDIA } from "./run-identity";
import { CellPlaceholder } from "./table-cells";
import { RunsReadError } from "./runs-read-error";
import { UnfoldLead } from "./unfold-lead";
import type { NamedRun } from "../hooks/use-run-agent-name";
import { useRunPageLink } from "../hooks/use-run-page-href";
import type { RunsAwaited } from "../hooks/use-run-tree";
import type { RunUnfolding } from "../hooks/use-unfolded-runs";
import { conversationKey, describeMessages, heldConversation } from "../lib/run-conversation";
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
  /** The lines unfold — see `use-unfolded-runs.ts`. */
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
  const { t } = useTranslation("agents");
  const runHref = useRunPageLink();

  const awaited = (
    { loading, failure }: RunsAwaited,
    message: string,
    held: Omit<Extract<RowBelow, { placeholders: number }>, "placeholders">,
  ): RowBelow[] => {
    if (loading > 0) return [{ muted: true, placeholders: loading, ...held }];
    if (!failure) return [];
    return [{ muted: true, message: <RunsReadError message={message} {...failure} /> }];
  };

  /** What stands under a row for the runs still to read there. */
  const rowsBelow = new Map<RunTableRow, RowBelow[]>();
  const rows = runs.flatMap((run): RunTableRow[] => {
    const line: RunTableRow = { kind: "line", run };
    if (!unfolding?.isUnfolded(conversationKey(run))) return [line];
    const { subRuns, messages } = unfolding.below(run);
    const above: RunTableRow[] = [
      line,
      ...subRuns.rows.map((row) => ({ kind: "sub" as const, ...row })),
    ];
    // The two kinds hang from different rows once the sub-runs are read, from the line until then.
    const hang = (row: RunTableRow, below: RowBelow[]) =>
      rowsBelow.set(row, [...(rowsBelow.get(row) ?? []), ...below]);
    hang(
      line,
      awaited(subRuns, t("runs.subRunsError"), {
        lead: <UnfoldLead level={1} />,
        cells: { run: <CellPlaceholder icon={RUN_ROW_MEDIA} twoLines />, trigger: null },
      }),
    );
    hang(
      above[above.length - 1]!,
      awaited(messages, t("runs.messagesError"), {
        lead: <UnfoldLead level={1} mark={MessageSquare} />,
      }),
    );
    return [
      ...above,
      ...messages.rows.map((message) => ({ kind: "message" as const, run: message })),
    ];
  });

  /** The link's whole name: the level and the pills are drawn, and a label hides what it covers. */
  const rowLabel = (row: RunTableRow) => {
    const number = shownRunNumber(row.run);
    const agent = agentName(row.run);
    const conversation = heldConversation(row.run);
    return [
      number === null ? agent : t("runs.rowLabel", { number, agent }),
      row.kind === "sub" && t("runs.rowLevel", { level: row.level }),
      row.kind === "message" && t("runs.rowMessage"),
      row.run.sub_runs && describeSubRuns(row.run.sub_runs, t).sentence,
      conversation && describeMessages(conversation, t).sentence,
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
      // A run may be both a sub-run of the line's and one of its messages.
      rowKey={({ kind, run }) => (kind === "line" ? conversationKey(run) : `${kind}:${run.id}`)}
      // A run whose page would 404 (a deleted agent's) stays static rather than leading nowhere.
      rowHref={({ run }) => runHref(run)}
      rowLabel={rowLabel}
      rowState={({ run }) => ({ runNumber: run.runNumber })}
      rowMuted={(row) => row.kind !== "line"}
      rowBelow={(row) => rowsBelow.get(row)}
    />
  );
}
