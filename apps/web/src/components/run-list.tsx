// SPDX-License-Identifier: Apache-2.0

/**
 * A page of runs, one line per conversation held with them: the query, the paging, and the table
 * underneath.
 *
 * Agent names resolve in `use-run-agent-name.ts` and their tiles in
 * `use-run-agent-identity.ts`; the table draws the rows.
 * What is left here is fetching.
 */

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useFirstRunsPage, useRuns, type RunKindFilter } from "../hooks/use-paginated-runs";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { useRunAgentIdentity } from "../hooks/use-run-agent-identity";
import { useUnfoldedRuns } from "../hooks/use-unfolded-runs";
import { useDebouncedValue } from "../hooks/use-debounced-value";
import { MatchingSubRuns } from "./matching-sub-runs";
import { RunsTable } from "./runs-table";
import { useRunColumns } from "./run-columns";
import { EmptyState, ErrorState } from "./page-states";
import { useColumnVisibility } from "../stores/column-visibility-store";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { RunStatus } from "@appstrate/core/run-status";
import { conversationName } from "../lib/run-conversation";
import type { RunSpaceScope } from "../lib/space-filter";
import type { RunPeriod } from "../lib/run-period";
import type { useRunLevelFilter } from "../hooks/use-run-level-filter";
import { KeysetListFooter, type ColumnMenuSpec } from "./list-toolbar";
import { PlayCircle } from "lucide-react";

interface RunListProps {
  packageId?: string;
  scheduleId?: string;
  /** Custom empty state (replaces default) */
  emptyState?: React.ReactNode;
  /** Preview row shown above the first page (e.g. scheduled next-run) */
  banner?: React.ReactNode;
  /** Filter runs by user -- "me" for current user only */
  user?: "me";
  /** Filter runs by kind -- "all" | "package" | "inline" */
  kind?: RunKindFilter;
  /** Filter runs by lifecycle status — one, or several at once. */
  status?: RunStatus[];
  /** Free text: the agent a run executed, the error it ended on, its number. */
  search?: string;
  /** One agent's runs in a list of several agents' (the runs page's filter): unlike `packageId`, each row keeps naming its agent. */
  agent?: string;
  period?: RunPeriod;
  unread?: boolean;
  /** Only the runs that wait for the reader's answer. */
  awaitingAnswer?: boolean;
  /** Also the messages of the reader's own conversations. */
  messages?: boolean;
  /** Only the runs of conversations, or only the other runs. */
  inConversation?: boolean;
  /** Each line goes by the name of its conversation, which its person can change from its menu. */
  conversations?: boolean;
  /** Every space the reader reaches instead of the current one; each row then names its space. */
  spanning?: boolean;
  /** With `spanning`: only the runs of these spaces (the runs page's space filter). */
  spaces?: RunSpaceScope;
  /** On `root`: roots alone, unfolding their sub-runs, with a way to the sub-runs the filters also match. */
  levels?: Pick<ReturnType<typeof useRunLevelFilter>, "level" | "showEveryLevel">;
  /**
   * The bar above the table.
   *
   * A render prop rather than props the page reads for itself: the columns live
   * here, and the bar's column menu has to name the same ones the table draws.
   * The page still owns WHAT the bar says.
   */
  toolbar?: (bar: { columns: ColumnMenuSpec }) => React.ReactNode;
}

export function RunList({
  packageId,
  scheduleId,
  emptyState,
  banner,
  user,
  kind,
  status,
  search,
  agent,
  period,
  unread,
  awaitingAnswer,
  messages,
  inConversation,
  conversations = false,
  spanning = false,
  spaces,
  levels,
  toolbar,
}: RunListProps) {
  const { t } = useTranslation(["agents"]);
  // Inside one agent (its tab, a schedule's history) the « Run » column leads
  // with the number: the agent is the page's title.
  const oneAgent = packageId != null || scheduleId != null;
  // The search asks once the typing pauses; clearing it asks at once.
  const debouncedSearch = useDebouncedValue(search ?? "");
  const querySearch = search ? debouncedSearch : "";

  const rootsOnly = levels?.level === "root";
  const request = {
    packageId: packageId ?? agent,
    scheduleId,
    user,
    kind,
    status,
    spanning,
    spaces,
    search: querySearch || undefined,
    period,
    unread,
    awaitingAnswer,
    messages,
    inConversation,
  };
  const query = useRuns({ ...request, level: levels?.level });
  const { data, isLoading, isError, error } = query;

  const runs: EnrichedRun[] = useMemo(() => data?.pages.flatMap((page) => page.data) ?? [], [data]);
  // Undefined until the request answers: `?? 0` would tell the footer there were zero runs on a 500.
  const total = data?.pages[data.pages.length - 1]?.total;

  // Only what may match a sub-run and not its root asks: a tree is one person's, in one space.
  const asksSubRuns =
    rootsOnly &&
    (inConversation !== undefined ||
      Boolean(querySearch || status?.length || agent || kind || period));
  const matching = useFirstRunsPage({
    ...request,
    level: "sub",
    everyRun: true,
    limit: 1,
    enabled: asksSubRuns,
  });
  const matchingSubRuns = asksSubRuns ? (matching.data?.total ?? (matching.isError ? null : 0)) : 0;

  // An unfolded sub-run is another agent's, whatever the list is of.
  const agentName = useRunAgentName({ spanning });
  const agentIdentity = useRunAgentIdentity(spanning);
  const lineName = conversations
    ? (run: EnrichedRun) => conversationName(run, agentName(run))
    : undefined;
  const unfolding = useUnfoldedRuns(runs, { roots: rootsOnly || scheduleId != null });
  const allColumns = useRunColumns({
    agentName,
    agentIdentity,
    oneAgent,
    spanning: spanning && scheduleId == null,
    unfolding,
    lineName,
  });
  // Per TABLE, not per screen: the run list keeps its columns wherever it is
  // shown — the runs page, an agent's tab, a schedule's history.
  const { columns, menu } = useColumnVisibility("runs", allColumns);

  // A refused or failed listing is not "no runs": the body says the refusal.
  // Only when nothing was loaded: a failed background refetch keeps the rows.
  const failed = isError && !data;
  const errorBody = <ErrorState error={error} compact />;
  const emptyBody = emptyState ?? (
    <EmptyState message={t("detail.emptyRuns")} icon={PlayCircle} compact />
  );

  return (
    <div>
      {toolbar?.({ columns: menu })}

      {rootsOnly && <MatchingSubRuns count={matchingSubRuns} onShow={levels.showEveryLevel} />}

      <RunsTable
        runs={runs}
        columns={columns}
        agentName={agentName}
        lineName={lineName}
        unfolding={unfolding}
        isLoading={isLoading}
        isError={failed}
        error={errorBody}
        empty={emptyBody}
        banner={banner}
      />

      {/* Silent until the first page answers: a count on a loading or failed list would claim "0 run". */}
      <KeysetListFooter
        query={query}
        loaded={runs.length}
        total={total}
        ready={!isLoading && !failed}
      />
    </div>
  );
}
