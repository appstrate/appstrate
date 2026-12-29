// SPDX-License-Identifier: Apache-2.0

/** The runs a run launched: its tree on one timeline, and apart, the roots among them. A section of the Overview. */

import { createContext, useContext, useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import { useLiveElapsedMs } from "@appstrate/ui/use-live-elapsed-ms";
import { useMcpRuns } from "../../hooks/use-mcp-runs";
import { useRunAgentIdentity, type RunAgentIdentity } from "../../hooks/use-run-agent-identity";
import { useRunAgentName } from "../../hooks/use-run-agent-name";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import type { RunsBelow, TreeRun } from "../../hooks/use-run-tree";
import { formatNumber } from "../../lib/format-number";
import { isQueryInFlight } from "../../lib/query-state";
import { isInFlight, runBar, timelineAxis, type TimeAxis } from "../../lib/run-timeline";
import { runReference, shownRunNumber } from "../../lib/run-title";
import { shownRunStatus } from "../../lib/shown-run-status";
import { INTEGRATED_TABLE_SURFACE } from "../../lib/table-surface";
import { DataTable, type DataColumn, type RowBelow } from "../data-table";
import { PackageIcon } from "../package-icon";
import { isCostKnown, totalRunCost, type CostedRun } from "../run-cost";
import { RunChatLink } from "../run-chat-link";
import { RunCostReadout } from "../run-cost-readout";
import { RunDuration } from "../run-duration";
import { RunProvenanceBadges } from "../run-provenance-badges";
import { RunTotalCost } from "../run-total-cost";
import { RunsReadError } from "../runs-read-error";
import { PanelSection } from "../side-panel/panel-section";
import { SkeletonLine } from "../skeleton-line";
import { SpaceNameOf } from "../space-name";
import { RunStatusBadge } from "../status-badge";
import { SubRunsPill } from "../sub-runs-pill";
import { LevelIndent } from "../unfold-lead";
import { RunDegradedBadge } from "./run-warnings";

/** Runs in one table: the tree's have a level, 0 for the run whose page it is. */
interface Row {
  run: TreeRun;
  level: number;
}

type OpenRun = (run: TreeRun) => void;

/** The roots the run launched: their one page of `total`. */
interface McpRuns {
  rows: Row[];
  total: number;
  loading: boolean;
  failure: RunsBelow["failure"];
}

export function RunTreeCard({
  run,
  below,
  mcpLaunches,
  onOpenRun,
  className,
}: {
  /** With the `sub_runs` of its tree (`useRunInTree`). */
  run: EnrichedRun;
  below: RunsBelow | null;
  /** As {@link useMcpRuns} takes it. */
  mcpLaunches: readonly string[] | null;
  /** What a plain press on a row does in place of going to the run's page. */
  onOpenRun?: OpenRun | undefined;
  className?: string;
}) {
  const { t } = useTranslation("agents");
  const mcp = useMcpRuns(run.id, mcpLaunches);
  const mcpRuns: McpRuns = {
    rows: (mcp.data?.runs ?? []).map((launched) => ({ run: launched, level: 0 })),
    total: mcp.data?.total ?? 0,
    // Waited for only when the transcript says there are some.
    loading: !!mcpLaunches?.length && isQueryInFlight(mcp),
    failure:
      !mcp.data && mcp.error ? { error: mcp.error, retry: () => void mcp.refetch() } : undefined,
  };
  const apart = mcpRuns.rows.length > 0 || mcpRuns.loading || mcpRuns.failure;
  // The sub-runs of a run whose tree lost its root are listed too: nothing on their rows says so.
  const allMcp =
    mcpLaunches !== null &&
    mcpRuns.total <= mcpLaunches.length &&
    mcpRuns.rows.every((row) => mcpLaunches.includes(row.run.id));
  if (!below && !apart) return null;

  return (
    <PanelSection
      title={t("run.tree.title")}
      quiet
      flush
      // Runs known to be below and not counted yet: a total would leave them out.
      aside={below && !run.sub_runs ? undefined : <TreeTotal run={run} />}
      className={className}
    >
      {/* The rows start and end where the title and the total do. */}
      <div
        {...INTEGRATED_TABLE_SURFACE}
        className="max-h-[36rem] overflow-y-auto [&_tr>:first-child]:pl-4 [&_tr>:last-child]:pr-4"
      >
        <TreeTable run={run} below={below} onOpenRun={onOpenRun} />
        {apart && <RunsApart run={run} {...mcpRuns} allMcp={allMcp} onOpenRun={onOpenRun} />}
      </div>
    </PanelSection>
  );
}

/** « 6 runs · 0,31 $ à ce stade » */
function TreeTotal({ run }: { run: EnrichedRun }) {
  const { t } = useTranslation("agents");
  const spent = totalRunCost(run);
  const count = 1 + (run.sub_runs?.total ?? 0);
  return (
    <span className="text-muted-foreground text-xs tabular-nums">
      {t("run.tree.runs", { count })}
      {isCostKnown(spent) && (
        <>
          {" · "}
          <RunCostReadout {...spent} />
        </>
      )}
      {spent.inFlight && ` ${t("run.tree.soFar")}`}
    </span>
  );
}

const AxisContext = createContext<TimeAxis | null>(null);

/** Holds the clock, so that a tick draws the bars again and not the table around them. */
function TimelineScope({ runs, children }: { runs: readonly TreeRun[]; children: ReactNode }) {
  const startedAt = runs[0]!.started_at;
  const elapsed = useLiveElapsedMs(runs.some(isInFlight) ? startedAt : null) ?? 0;
  const axis = startedAt ? timelineAxis(runs, Date.parse(startedAt) + elapsed) : null;
  return <AxisContext value={axis}>{children}</AxisContext>;
}

function TimelineBar({ run }: { run: TreeRun }) {
  const axis = useContext(AxisContext);
  const bar = axis && runBar(run, axis);
  return (
    <span aria-hidden className="bg-muted relative block h-2.5 w-full rounded-full">
      {bar && (
        <span
          data-timeline-bar
          // The least width that shows, kept on the track for a run that ended it.
          style={{ left: `min(${bar.offset}%, 100% - 4px)`, width: `max(${bar.width}%, 4px)` }}
          className={cn(
            "absolute inset-y-0 rounded-full",
            isFailedRunStatus(run.status) ? "bg-destructive" : "bg-primary",
          )}
        />
      )}
    </span>
  );
}

/**
 * A run's agent, then its number and its status, unless it succeeded: a screen reader is told so.
 * What follows the name wraps under it, then the name takes a second line, before it is cut.
 */
function RunCell({
  run,
  level,
  current,
  agentName,
  identity,
  children,
}: Row & {
  current: boolean;
  agentName: string;
  identity: RunAgentIdentity;
  children?: ReactNode;
}) {
  const { t } = useTranslation(["agents", "common"]);
  const number = shownRunNumber(run);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5">
      <PackageIcon
        type="agent"
        id={run.packageId ?? agentName}
        name={agentName}
        icon={identity.icon}
        color={identity.color}
        className="size-6 rounded-md @max-xs/table:hidden"
      />
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span
          aria-current={current ? "page" : undefined}
          className={cn(
            "line-clamp-2 max-w-full text-sm wrap-break-word @max-xs/table:line-clamp-3 @max-xs/table:text-xs",
            current ? "font-semibold" : "font-medium",
          )}
          title={agentName}
        >
          {agentName}
        </span>
        {number !== null && (
          <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{`#${number}`}</span>
        )}
        <RunProvenanceBadges run={run} />
        <RunDegradedBadge metadata={run.metadata} />
        {run.status === "success" ? (
          <span className="sr-only">{t("status.success", { ns: "common" })}</span>
        ) : (
          <RunStatusBadge status={shownRunStatus(run)} compact />
        )}
        {children}
        {level > 0 && <span className="sr-only">{t("runs.rowLevel", { level })}</span>}
      </span>
    </span>
  );
}

/**
 * The columns both tables share: which run, how long, how much (`cost`, a run's own by default).
 * The figures are as narrow as their longest values, so that the agent has the rest: the three
 * together hold in the narrowest panel (360 px), and with the timeline in a 32rem table.
 */
function useRunCells(run: EnrichedRun, rows: readonly Row[]) {
  const { t } = useTranslation("agents");
  const spanning = rows.some((row) => row.run.spaceId !== run.spaceId);
  const agentName = useRunAgentName({ spanning });
  const identityOf = useRunAgentIdentity(spanning);
  const duration: DataColumn<Row> = {
    id: "duration",
    header: t("run.infoDuration"),
    width: 100,
    narrowWidth: 96,
    align: "end",
    cell: ({ run: { status, started_at, duration } }) => (
      <RunDuration
        status={status}
        startedAt={started_at}
        duration={duration}
        className="text-right"
      />
    ),
  };
  return {
    agent: (extra?: (row: Row) => ReactNode): DataColumn<Row> => ({
      id: "agent",
      header: t("run.tree.agent"),
      identity: true,
      width: 204,
      narrowWidth: 118,
      elastic: true,
      lead: ({ level }) => (level > 0 ? <LevelIndent level={level} /> : null),
      cell: (row) => (
        <RunCell
          run={row.run}
          level={row.level}
          current={row.run.id === run.id}
          agentName={agentName(row.run)}
          identity={identityOf(row.run)}
        >
          {extra?.(row)}
        </RunCell>
      ),
      // The page's head says it of its own run.
      under: ({ run: shown }) =>
        shown.id === run.id ? null : (
          // Under the name, past the tile.
          <div className="flex pl-8.5 @max-xs/table:pl-0">
            <RunChatLink run={shown} name={runReference(agentName(shown), shown)} />
          </div>
        ),
      placeholder: (
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <Skeleton className="size-6 shrink-0 rounded-md" />
          <SkeletonLine className="w-32 max-w-full text-sm" />
        </span>
      ),
    }),
    duration,
    cost: (costed: (run: TreeRun) => CostedRun): DataColumn<Row> => ({
      id: "cost",
      header: t("run.tree.cost"),
      width: 84,
      align: "end",
      cell: ({ run: shown }) => (
        <span className="relative z-10 text-xs tabular-nums">
          <RunTotalCost run={costed(shown)} />
        </span>
      ),
    }),
  };
}

function TreeTable({
  run,
  below,
  onOpenRun,
}: {
  run: EnrichedRun;
  below: RunsBelow | null;
  onOpenRun: OpenRun | undefined;
}) {
  const { t } = useTranslation("agents");
  const runHref = useRunPageLink();
  const rows: Row[] = [{ run, level: 0 }, ...(below?.rows ?? [])];
  const cells = useRunCells(run, rows);
  const waiting: RowBelow[] | undefined = below?.failure
    ? [{ message: <RunsReadError message={t("runs.subRunsError")} {...below.failure} /> }]
    : below && below.loading > 0
      ? [{ placeholders: below.loading, lead: <LevelIndent level={1} /> }]
      : undefined;

  return (
    <TimelineScope runs={rows.map((row) => row.run)}>
      <DataTable
        tableId="run-tree"
        label={t("run.tree.title")}
        columns={[
          cells.agent(),
          {
            id: "timeline",
            header: t("run.tree.timeline"),
            width: 120,
            wideOnly: true,
            cell: (row) => <TimelineBar run={row.run} />,
          },
          cells.duration,
          cells.cost((shown) => ({ ...shown, sub_runs: null })),
        ]}
        rows={rows}
        empty={null}
        rowKey={(row) => row.run.id}
        rowHref={(row) => (row.run.id === run.id ? undefined : runHref(row.run))}
        rowAction={onOpenRun && ((row) => onOpenRun(row.run))}
        rowActionable={(row) => row.run.id !== run.id}
        rowState={(row) => ({ runNumber: row.run.runNumber })}
        rowBelow={(row) => (row.run.id === run.id ? waiting : undefined)}
      />
    </TimelineScope>
  );
}

/** Roots of trees of their own, outside this one's count and total: each says what its tree cost. */
function RunsApart({
  run,
  rows,
  total,
  loading,
  failure,
  allMcp,
  onOpenRun,
}: McpRuns & { run: EnrichedRun; allMcp: boolean; onOpenRun: OpenRun | undefined }) {
  const { t } = useTranslation("agents");
  const titleId = useId();
  const title = t(allMcp ? "run.mcpRuns.title" : "run.mcpRuns.otherTitle");
  const runHref = useRunPageLink();
  const cells = useRunCells(run, rows);

  return (
    <section aria-labelledby={titleId} className="border-t">
      <h3 id={titleId} className="text-muted-foreground px-4 pt-4 pb-3 text-sm font-semibold">
        {title}
      </h3>
      <DataTable
        tableId="run-mcp-runs"
        label={title}
        columns={[
          cells.agent(({ run: launched }) => (
            <>
              <SubRunsPill subRuns={launched.sub_runs} />
              {launched.spaceId !== run.spaceId && (
                <SpaceNameOf spaceId={launched.spaceId} className="text-muted-foreground" />
              )}
            </>
          )),
          cells.duration,
          cells.cost((launched) => launched),
        ]}
        rows={rows}
        isLoading={loading}
        isError={!!failure}
        error={
          failure && (
            <div className="border-t px-4 py-2">
              <RunsReadError message={t("run.mcpRuns.error")} {...failure} />
            </div>
          )
        }
        empty={null}
        rowKey={(row) => row.run.id}
        rowHref={(row) => runHref(row.run)}
        rowAction={onOpenRun && ((row) => onOpenRun(row.run))}
        rowState={(row) => ({ runNumber: row.run.runNumber })}
      />
      {total > rows.length && rows.length > 0 && (
        <p className="text-muted-foreground border-t px-4 py-2 text-xs">
          {t("run.mcpRuns.truncated", {
            shown: formatNumber(rows.length),
            total: formatNumber(total),
          })}
        </p>
      )}
    </section>
  );
}
