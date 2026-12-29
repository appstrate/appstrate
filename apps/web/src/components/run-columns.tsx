// SPDX-License-Identifier: Apache-2.0

/**
 * The runs column set over {@link DataTable}. The status leads, in a column of its
 * own: finding what failed or still runs is reading down the list, and that needs
 * the icons lined up at the edge the eye starts from.
 *
 * The set is ONE array of column literals. Widths, breakpoint behaviour,
 * alignment and content sit together per column, so adding one is one edit
 * rather than the same key typed into five parallel maps.
 */

import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { NamedRun } from "../hooks/use-run-agent-name";
import type { RunAgentIdentity } from "../hooks/use-run-agent-identity";
import type { TreeRun } from "../hooks/use-run-tree";
import type { RunUnfolding } from "../hooks/use-unfolded-runs";
import { isLineUnread, runRowKey } from "../lib/run-conversation";
import { runReference } from "../lib/run-title";
import { shownRunStatus } from "../lib/shown-run-status";
import type { DataColumn } from "./data-table";
import { RUN_ROW_MEDIA, RunIdentity } from "./run-identity";
import { ConversationRowActions } from "./conversation-row-actions";
import { rowActionsColumn } from "./row-actions-column";
import { lineCost } from "./run-cost";
import { SpendReadout } from "./run-total-cost";
import { RunStatusMark } from "./status-badge";
import { RunTrigger } from "./run-trigger";
import { useSpaceColumn } from "./space-column";
import { UnfoldLead } from "./unfold-lead";
import { SkeletonLine } from "./skeleton-line";
import { CellPlaceholder } from "./table-cells";

/** A line, or a sub-run it unfolds (`level` from 1). */
export type RunTableRow =
  { kind: "line"; run: EnrichedRun } | { kind: "sub"; run: TreeRun; level: number };

/**
 * The column set, as a value the caller holds.
 *
 * A hook rather than a constant because every header is translated, and a value
 * the CALLER holds because the toolbar's column menu and the table have to be
 * talking about the same columns — the menu names them, the table draws
 * whatever is left of them.
 */
export function useRunColumns({
  agentName,
  agentIdentity,
  oneAgent = false,
  spanning = false,
  unfolding,
  lineName,
}: {
  /** What to call the agent a run executed — see `use-run-agent-name.ts`. */
  agentName: (run: NamedRun) => string;
  /** Its tile, drawn before the name — see `use-run-agent-identity.ts`. */
  agentIdentity: (run: Pick<EnrichedRun, "packageId" | "package_ephemeral">) => RunAgentIdentity;
  /**
   * Every listed run is one agent's (its tab, a schedule's history): the agent
   * would repeat the page title on every row, so the « Run » column leads with
   * the number instead. A sub-run is another agent's and names it.
   */
  oneAgent?: boolean;
  /** The list spans several spaces: each row names its own. */
  spanning?: boolean;
  /** The lines unfold — see `use-unfolded-runs.ts`. */
  unfolding?: RunUnfolding;
  /** The lines are conversations: what each is called. Its person's has a menu, to rename it. */
  lineName?: (run: EnrichedRun) => string;
}): DataColumn<RunTableRow>[] {
  const { t } = useTranslation(["agents"]);
  const spaceColumn = useSpaceColumn<RunTableRow["run"]>(spanning);

  const unfoldOf = (row: RunTableRow, { holds, isUnfolded, toggle }: RunUnfolding) => {
    if (row.kind === "line" ? !holds(row.run) : !row.run.sub_runs) return undefined;
    const key = runRowKey(row);
    return {
      label: t("runs.subRunsOf", { run: runReference(agentName(row.run), row.run) }),
      open: isUnfolded(key),
      onToggle: () => toggle(key),
    };
  };

  return [
    {
      id: "status",
      header: t("runs.column.status"),
      // The icon says it is a status: a head would only take room.
      hideHeader: true,
      // The 16px icon plus the cell's padding (12px each side), which the unread dot overflows into.
      width: 40,
      resizable: false,
      cell: ({ run }) => <RunStatusMark status={shownRunStatus(run)} unread={isLineUnread(run)} />,
      placeholder: <Skeleton className="size-4 shrink-0 rounded-full" />,
    },
    {
      id: "run",
      header: t("runs.column.run"),
      // The row's name, though the status comes first: it carries the row's
      // link, stays in place when the table scrolls, and cannot be hidden.
      identity: true,
      // A name of some twenty characters whole down to level 2.
      width: 320,
      narrowWidth: 240,
      elastic: true,
      lead: unfolding?.gutter
        ? (row) => (
            <UnfoldLead
              level={row.kind === "sub" ? row.level : 0}
              unfold={unfoldOf(row, unfolding)}
            />
          )
        : undefined,
      cell: (row) => (
        <RunIdentity
          run={row.run}
          agent={
            oneAgent && row.kind !== "sub"
              ? undefined
              : { name: agentName(row.run), identity: agentIdentity(row.run) }
          }
          conversation={row.kind === "line" ? lineName?.(row.run) : undefined}
        />
      ),
      placeholder: <CellPlaceholder icon={oneAgent ? undefined : RUN_ROW_MEDIA} twoLines />,
    },
    ...spaceColumn.map(({ id, header, cell }) => ({
      id,
      header,
      width: 160,
      cell: ({ run }: RunTableRow) => cell(run),
    })),
    {
      id: "cost",
      header: t("runs.column.cost"),
      width: 116,
      align: "end",
      // Raised over the row's link, for the tooltip of a figure that needs one.
      cell: ({ run }) => (
        <span className="relative z-10 text-xs tabular-nums">
          <SpendReadout spend={lineCost(run)} />
        </span>
      ),
      placeholder: <SkeletonLine className="w-14 text-xs" />,
    },
    {
      id: "trigger",
      header: t("runs.column.trigger"),
      width: 200,
      cell: ({ kind, run }) =>
        // The rows above a sub-run already say what launched it.
        kind === "line" && <RunTrigger run={run} agentName={agentName} />,
    },
    ...(lineName
      ? [
          rowActionsColumn<RunTableRow>(
            (row) =>
              row.kind === "line" && (
                <ConversationRowActions run={row.run} name={lineName(row.run)} />
              ),
          ),
        ]
      : []),
  ];
}
