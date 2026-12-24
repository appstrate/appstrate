// SPDX-License-Identifier: Apache-2.0

/**
 * The runs column set over {@link DataTable}. The status leads, in a column of its
 * own: finding what failed or still runs is reading down the list, and that needs
 * the badges lined up at the edge the eye starts from.
 *
 * The set is ONE array of column literals. Widths, breakpoint behaviour,
 * alignment and content sit together per column, so adding one is one edit
 * rather than the same key typed into five parallel maps.
 */

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { NamedRun } from "../hooks/use-run-agent-name";
import type { RunAgentIdentity } from "../hooks/use-run-agent-identity";
import type { MessageRun } from "../hooks/use-run-conversation";
import type { TreeRun } from "../hooks/use-run-tree";
import type { RunUnfolding } from "../hooks/use-unfolded-runs";
import { conversationKey, heldConversation, isLineUnread } from "../lib/run-conversation";
import { runReference } from "../lib/run-title";
import type { DataColumn } from "./data-table";
import { RUN_ROW_MEDIA, RunIdentity } from "./run-identity";
import { PreviousTurnLine } from "./previous-turn-line";
import { lineCost } from "./run-cost";
import { SpendReadout } from "./run-total-cost";
import { RunStatusBadge } from "./status-badge";
import { RunTrigger } from "./run-trigger";
import { useSpaceColumn } from "./space-column";
import { UnfoldLead } from "./unfold-lead";
import { SkeletonLine } from "./skeleton-line";
import { CellPlaceholder } from "./table-cells";

/**
 * A line of the list, and what it unfolds: the sub-runs of its run (`level` from 1), the other
 * messages of the conversation it stands for.
 */
export type RunTableRow =
  | { kind: "line"; run: EnrichedRun }
  | { kind: "sub"; run: TreeRun; level: number }
  | { kind: "message"; run: MessageRun };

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
}): DataColumn<RunTableRow>[] {
  const { t } = useTranslation(["agents"]);
  const spaceColumn = useSpaceColumn<RunTableRow["run"]>(spanning);

  const unfoldOf = (row: RunTableRow, { holds, isUnfolded, toggle }: RunUnfolding) => {
    if (row.kind === "message") return undefined;
    const { subRuns, messages } =
      row.kind === "line" ? holds(row.run) : { subRuns: !!row.run.sub_runs, messages: false };
    if (!subRuns && !messages) return undefined;
    const run = runReference(agentName(row.run), row.run);
    const key = row.kind === "line" ? conversationKey(row.run) : row.run.id;
    let label = t("runs.subRunsOf", { run });
    if (messages) {
      label = subRuns ? t("runs.subRunsAndMessagesOf", { run }) : t("runs.messagesOf", { run });
    }
    return { label, open: isUnfolded(key), onToggle: () => toggle(key) };
  };
  const levelOf = (row: RunTableRow) => {
    if (row.kind === "line") return 0;
    return row.kind === "sub" ? row.level : 1;
  };

  return [
    {
      id: "status",
      header: t("runs.column.status"),
      // The badge says it is a status: a head would only take room.
      hideHeader: true,
      // The pill alone plus the cell's padding (12px each side): the unread dot
      // is absolute and overflows into that padding. The longest pill,
      // « en attente », measures 98.3px (100 with room); the compact icon is 16px.
      width: 124,
      // In a table under 32rem the compact badge is its icon alone: the column follows.
      narrowWidth: 40,
      cell: ({ run }) => <RunStatusBadge status={run.status} compact unread={isLineUnread(run)} />,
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
              level={levelOf(row)}
              mark={row.kind === "message" ? MessageSquare : undefined}
              unfold={unfoldOf(row, unfolding)}
            />
          )
        : undefined,
      cell: ({ kind, run }) => (
        <RunIdentity
          run={run}
          agent={
            oneAgent && kind !== "sub"
              ? undefined
              : { name: agentName(run), identity: agentIdentity(run) }
          }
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
      cell: ({ kind, run }) => (
        <span className="flex min-w-0 flex-col items-start gap-0.5">
          {/* The rows above a sub-run already say what launched it. */}
          {kind !== "sub" && <RunTrigger run={run} agentName={agentName} />}
          {!heldConversation(run) && (
            <PreviousTurnLine run={run} name={runReference(agentName(run), run)} />
          )}
        </span>
      ),
    },
  ];
}
