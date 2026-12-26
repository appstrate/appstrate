// SPDX-License-Identifier: Apache-2.0

import { Fragment, useId, useState, type Dispatch, type ReactNode } from "react";
import { LayersIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RunStatus } from "@appstrate/core/run-status";
import { cn } from "@appstrate/ui/cn";
import { isFailedRunStatus, runStatusLabel } from "@appstrate/ui/transcript/run-call";
import { Button } from "@appstrate/ui/components/button";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { EmptyState, ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { PackageIcon } from "../../components/package-icon";
import {
  describeRunCost,
  isCostKnown,
  summarySpend,
  totalRunCost,
} from "../../components/run-cost";
import { RunCostReadout } from "../../components/run-cost-readout";
import { RunDuration } from "../../components/run-duration";
import { RowSpaceTile } from "../../components/run-row";
import { RunsReadError } from "../../components/runs-read-error";
import { SpaceNameOf } from "../../components/space-name";
import { UnfoldLead } from "../../components/unfold-lead";
import { useDebouncedValue } from "../../hooks/use-debounced-value";
import { runsBelow, useRunTree, type TreeRun } from "../../hooks/use-run-tree";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { isInFlight } from "../../lib/run-timeline";
import { runReference, shownRunNumber } from "../../lib/run-title";
import { describePreviousTurn } from "../../lib/run-turns";
import { shownRunStatus } from "../../lib/shown-run-status";
import { describeSubRuns } from "../../lib/sub-runs";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { LARGE_LIST, PanelGroups, PanelListFooter, PanelListToolbar } from "./panel-list-toolbar";
import {
  readShown,
  useConversationAgent,
  useConversationAgentLines,
  useConversationAgentNames,
  useConversationRuns,
  useConversationRunsSummary,
  type AgentsAsked,
  type AgentsFilter,
} from "./use-conversation-lists";

/** A line's box: the room before its tile, then two lines of text. */
const LINE_CLASS = "flex min-h-13 items-center gap-1.5 py-1.5 pr-4";
const linePadding = (gutter: boolean) => (gutter ? "pl-2" : "pl-4");

/** The line over the list, saying what the whole of it comes to. */
const HEAD_CLASS =
  "text-muted-foreground flex min-h-10 flex-wrap items-center justify-between gap-x-3 px-4 pt-2 text-xs";

/** The sub-agents a line unfolds, before the link to its page. */
const UNFOLDED_LINES = 5;

const PAGE_TONE: Record<RunStatus, string | null> = {
  pending: null,
  running: "text-primary",
  success: "text-success",
  input_required: "text-warning",
  failed: "text-destructive",
  timeout: "text-destructive",
  cancelled: null,
};

/** It goes, or an agent below it does. */
const goes = (run: TreeRun) => isInFlight(run) || (run.sub_runs?.active ?? 0) > 0;

/**
 * Where an agent stands: « 1 min 34 s · 0,0330 $ · 6 sous-agents » on its line, whose glyph says a
 * success, then the agent it is `inside`, for a list that names it. While its tree goes, how far it
 * is instead. The run it continues follows, and opens as an agent does. The line cuts what does not
 * fit: what matters least comes last. `onPage` says it all, on as many lines as it takes: its status
 * and its duration whatever they are, its own part of its tree's cost, its space when `spaced`.
 */
export function AgentFacts({
  run,
  name,
  onOpen,
  onPage = false,
  inside,
  spaced = false,
}: {
  run: TreeRun;
  /** The agent and its number (`runReference`). */
  name: string;
  onOpen: AgentLines["onOpen"];
  onPage?: boolean;
  inside?: string | undefined;
  spaced?: boolean;
}) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const { status, sub_runs: below } = run;
  const failed = isFailedRunStatus(status);
  const answered = shownRunStatus(run) === "answered";
  const word = (
    <span
      className={cn(
        "inline-block first-letter:uppercase",
        onPage ? !answered && PAGE_TONE[status] : failed && "text-destructive",
        !onPage && status === "success" && "sr-only",
      )}
    >
      {status === "timeout"
        ? t("context.agents.timedOut")
        : runStatusLabel(words.t, status, { answered })}
    </span>
  );
  const parts: [string, ReactNode][] = [];
  const treeGoes = below && goes(run);
  // On a line, sub-agents that go say it of the agent waiting for them.
  const waits = isInFlight(run) && !!below?.active;
  if (onPage || (status !== "success" && !waits)) parts.push(["status", word]);
  if ((onPage || !treeGoes) && (isInFlight(run) ? run.started_at !== null : run.duration)) {
    parts.push([
      "duration",
      <RunDuration
        status={status}
        startedAt={run.started_at}
        duration={run.duration}
        className="text-inherit"
      />,
    ]);
  }
  if (treeGoes) {
    const { active, failed: failures } = describeSubRuns(below, t);
    const over = below.total - below.active - below.failed;
    if (failures) parts.push(["failed", failures]);
    parts.push(["over", t("context.agents.finished", { count: over, total: below.total })]);
    if (active) parts.push(["active", active]);
  } else {
    const spent = totalRunCost(run);
    if ((onPage || !failed) && !isInFlight(run) && isCostKnown(spent)) {
      const own =
        onPage && below && run.cost !== null
          ? describeRunCost(run.cost, run.cost_pricing_status).text
          : null;
      parts.push([
        "cost",
        <>
          {/* Over the line's button: its caveat is a control of its own. */}
          <span className="pointer-events-auto">
            <RunCostReadout {...spent} />
          </span>
          {own === null ? null : t("context.agents.ownCost", { cost: own })}
        </>,
      ]);
    }
    if (!onPage && !failed && below) {
      parts.push(["below", t("transcript.run.subAgents", { count: below.total })]);
    }
  }
  const turn = describePreviousTurn(run, t);
  if (turn?.previous) {
    const { words: follows, previous } = turn;
    parts.push([
      "previous",
      <button
        type="button"
        aria-label={`${name} ${follows}`}
        onClick={() => onOpen(previous)}
        // Over the line's button. The line cuts what it holds: the outline stands inside.
        className="focus-visible:outline-ring pointer-events-auto inline-block rounded-sm first-letter:lowercase hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        {follows}
      </button>,
    ]);
  } else if (turn) {
    parts.push([
      "previous",
      <span className="inline-block first-letter:lowercase">{turn.words}</span>,
    ]);
  }
  if (inside !== undefined) parts.push(["inside", t("context.agents.inside", { agent: inside })]);
  if (spaced) {
    parts.push([
      "space",
      <SpaceNameOf
        spaceId={run.spaceId}
        className="text-muted-foreground inline-flex max-w-full align-bottom"
      />,
    ]);
  }
  // A page too narrow breaks between two parts, never inside one.
  return (
    <span className={cn(failed && !onPage && "text-destructive")}>
      {!onPage && status === "success" ? <>{word} </> : null}
      {parts.map(([key, part], index) => {
        const next = parts[index + 1]?.[0];
        return (
          <Fragment key={key}>
            <span
              className={cn(
                key !== "cost" && "whitespace-nowrap",
                // Its tile sets a space apart.
                next === "space" && "pr-1",
              )}
            >
              {part}
              {next && next !== "space" ? " ·" : null}
            </span>{" "}
          </Fragment>
        );
      })}
    </span>
  );
}

/** What every line of a list of agents is drawn with. */
type AgentLines = ReturnType<typeof useConversationAgentLines> & {
  onOpen: (run: Pick<TreeRun, "id">) => void;
};

/** An agent's tile: `size-8` leading its line, larger over its page. */
export function AgentTile({
  run,
  names: { agentName, identityOf },
  className = "size-8",
}: {
  run: TreeRun;
  names: AgentLines["names"];
  className?: string;
}) {
  const name = agentName(run);
  const { icon, color } = identityOf(run);
  return (
    <PackageIcon
      type="agent"
      id={run.packageId ?? name}
      name={name}
      icon={icon}
      color={color}
      className={cn("rounded-lg", className)}
    />
  );
}

/**
 * One agent: the line opens its page, the chevron before it unfolds its sub-agents. Two controls
 * side by side, the first covering the line behind what it says.
 */
export function AgentLine({
  run,
  level = 0,
  gutter = false,
  inside,
  lines: { names, onOpen },
  unfold,
}: {
  run: TreeRun;
  level?: number;
  /** Some line of the list has a chevron: this one keeps its room. */
  gutter?: boolean;
  /** The agent that launched it, where the list does not show it. */
  inside?: string | undefined;
  lines: Pick<AgentLines, "names" | "onOpen">;
  unfold?: { label: string; open: boolean; onToggle: () => void } | undefined;
}) {
  const factsId = useId();
  const name = names.agentName(run);
  const number = shownRunNumber(run);
  const reference = runReference(name, run);
  return (
    <div className={cn("relative isolate", LINE_CLASS, linePadding(gutter))}>
      <button
        type="button"
        aria-label={reference}
        title={reference}
        aria-describedby={factsId}
        onClick={() => onOpen(run)}
        className="hover:bg-muted/50 focus-visible:ring-ring absolute inset-0 z-0 transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
      />
      {gutter ? (
        <span className="pointer-events-none relative z-10 flex shrink-0 [&>button]:pointer-events-auto">
          <UnfoldLead level={level} unfold={unfold} />
        </span>
      ) : null}
      <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-3">
        <AgentTile run={run} names={names} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 gap-1 text-sm font-medium">
            <span className="truncate">{name}</span>
            {number !== null ? (
              <span className="text-muted-foreground shrink-0 font-normal">#{number}</span>
            ) : null}
          </span>
          <div
            id={factsId}
            className="text-muted-foreground flex min-h-4 min-w-0 items-center gap-1.5 text-xs leading-4"
          >
            <span className="truncate">
              <AgentFacts run={run} name={reference} onOpen={onOpen} inside={inside} />
            </span>
            {names.spanning ? <RowSpaceTile spaceId={run.spaceId} /> : null}
          </div>
        </div>
        <span className="relative flex shrink-0">
          <RunStatusIcon status={shownRunStatus(run) ?? run.status} className="size-4" />
          {run.unread ? (
            <span className="bg-destructive absolute -top-1 -right-1 size-1.5 rounded-full" />
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** An agent's line, over its first sub-agents once unfolded. */
function AgentBranch({
  run,
  level = 0,
  gutter,
  lines,
}: {
  run: TreeRun;
  level?: number;
  gutter: boolean;
  lines: AgentLines;
}) {
  const { t } = useTranslation("chat");
  const open = lines.isUnfolded(run.id);
  const agent = lines.names.agentName(run);
  return (
    <>
      <AgentLine
        run={run}
        level={level}
        gutter={gutter}
        lines={lines}
        unfold={
          run.sub_runs
            ? {
                label: t("context.agents.unfold", { agent }),
                open,
                onToggle: () => lines.onToggle(run.id),
              }
            : undefined
        }
      />
      {open && run.sub_runs ? (
        <div role="group" aria-label={t("context.agents.subAgentsOf", { agent })}>
          <SubAgents of={run} level={level + 1} limit={UNFOLDED_LINES} lines={lines} />
        </div>
      ) : null}
    </>
  );
}

const subAgentRank = (run: TreeRun) => (goes(run) ? 0 : isFailedRunStatus(run.status) ? 1 : 2);

/**
 * The agents an agent launched itself: those that go, then those that failed, then the others, each
 * in launch order. Past `limit`, a link to its page, which lists them all.
 */
export function SubAgents({
  of: parent,
  level = 0,
  limit = Infinity,
  lines,
}: {
  of: TreeRun;
  level?: number;
  limit?: number;
  lines: AgentLines;
}) {
  const { t } = useTranslation("chat");
  const total = parent.sub_runs?.total ?? 0;
  const tree = useRunTree(parent.root_run_id ?? parent.id, { enabled: lines.active });
  const { rows, loading, failure } = runsBelow(tree, parent, {
    expected: total,
    isUnfolded: () => false,
  });
  const agents = rows.map(({ run }) => run).sort((a, b) => subAgentRank(a) - subAgentRank(b));
  const gutter = level > 0 || agents.some((run) => run.sub_runs);
  return (
    <>
      {agents.slice(0, limit).map((run) => (
        <AgentBranch key={run.id} run={run} level={level} gutter={gutter} lines={lines} />
      ))}
      {agents.length > limit ? (
        <div className={cn("flex items-center gap-1.5 pb-1", linePadding(gutter))}>
          <span className="flex shrink-0">
            <UnfoldLead level={level} />
          </span>
          <Button
            variant="link"
            size="sm"
            className="text-muted-foreground desktop-pointer:h-8 h-11 px-0 pl-11 text-xs underline"
            onClick={() => lines.onOpen(parent)}
          >
            {t("context.agents.seeSubAgents", { count: total })}
          </Button>
        </div>
      ) : null}
      {loading > 0 ? (
        <Waiting>
          <AgentLinesSkeleton count={loading} level={level} gutter={gutter} />
        </Waiting>
      ) : null}
      {failure ? (
        <div className="px-4 py-1.5">
          <RunsReadError message={t("context.agents.subAgentsError")} {...failure} />
        </div>
      ) : null}
    </>
  );
}

const SKELETON_WIDTHS = ["w-32", "w-40", "w-28"] as const;

/** Lines on their way: the tile, two lines of text, after the room of the chevron. */
function AgentLinesSkeleton({
  count = SKELETON_WIDTHS.length,
  level = 0,
  gutter = false,
}: {
  count?: number;
  level?: number;
  gutter?: boolean;
}) {
  return SKELETON_WIDTHS.slice(0, count).map((width) => (
    <div key={width} className={cn(LINE_CLASS, linePadding(gutter))}>
      {gutter ? (
        <span className="flex shrink-0">
          <UnfoldLead level={level} />
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Skeleton className="size-8 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SkeletonLine className={cn("text-sm", width)} />
          <SkeletonLine className="w-36 max-w-full text-xs" />
        </div>
      </div>
    </div>
  ));
}

/** A tab's list on its way: the whole of it, under its head, dated if it is known to be `large`. */
export function AgentsSkeleton({
  launches = true,
  large = false,
}: {
  launches?: boolean;
  large?: boolean;
}) {
  return (
    <Waiting>
      {launches ? (
        <div className={HEAD_CLASS}>
          <SkeletonLine className="w-20" />
          <SkeletonLine className="w-12" />
        </div>
      ) : null}
      {launches && large ? <SkeletonLine className="mx-4 mt-3 mb-1 w-20 text-xs" /> : null}
      <div className={cn(!(launches && large) && "py-1")}>
        <AgentLinesSkeleton />
      </div>
    </Waiting>
  );
}

/** The agent `runId` on its own line, as the lists draw it. */
export function AgentLineOf({
  runId,
  active,
  onOpen,
}: {
  runId: string;
  active: boolean;
  onOpen: AgentLines["onOpen"];
}) {
  const { query, run } = useConversationAgent(runId, active);
  const names = useConversationAgentNames(active);
  if (run) return <AgentLine run={run} lines={{ names, onOpen }} />;
  if (query.error) return <ErrorState error={query.error} compact />;
  return (
    <Waiting>
      <AgentLinesSkeleton count={1} />
    </Waiting>
  );
}

/** How many agents the assistant launched itself, and what they cost with every one below them. */
function AgentsHead({
  launched,
  sum,
}: {
  launched: number;
  sum: ReturnType<typeof useConversationRunsSummary>["data"];
}) {
  const { t } = useTranslation("chat");
  const spent = sum && summarySpend(sum);
  return (
    <div className={HEAD_CLASS}>
      <p>{t("context.agents.launches", { count: launched })}</p>
      {spent && isCostKnown(spent) ? (
        <p className="tabular-nums">
          <RunCostReadout {...spent} />
        </p>
      ) : null}
    </div>
  );
}

/** What says there is nothing under each filter. */
const NONE_KEPT: Record<AgentsFilter, string> = {
  all: "context.agents.empty",
  going: "context.agents.noneGoing",
  failed: "context.agents.noneFailed",
};

/**
 * The rows the reader asked for: the launches with their sub-agents to unfold, under their dates in
 * a large list, or, searched or filtered, the agents of every level that match, side by side.
 */
function AgentRows({
  read: { query, runs, total, launches },
  asked: { search, filter },
  large,
  sum,
  lines,
}: {
  read: ReturnType<typeof useConversationRuns>;
  asked: AgentsAsked;
  large: boolean;
  sum: ReturnType<typeof useConversationRunsSummary>["data"];
  lines: AgentLines;
}) {
  const { t } = useTranslation("chat");
  if (runs.length === 0) {
    return (
      <EmptyState
        message={t(search ? "context.agents.noMatch" : NONE_KEPT[filter])}
        icon={LayersIcon}
        compact
      />
    );
  }
  const gutter = runs.some((run) => run.sub_runs);
  const branch = (run: TreeRun) => (
    <AgentBranch key={run.id} run={run} gutter={gutter} lines={lines} />
  );
  return (
    <>
      {launches ? <AgentsHead launched={total} sum={sum} /> : null}
      {launches && large ? (
        <PanelGroups
          rows={runs}
          // Set as the run is created, before it starts.
          dateOf={(run) => run.started_at ?? ""}
          first={{ label: t("context.agents.filter.going"), holds: goes }}
        >
          {branch}
        </PanelGroups>
      ) : (
        <div className="py-1">
          {launches
            ? runs.map(branch)
            : runs.map((run) => (
                <AgentLine
                  key={run.id}
                  run={run}
                  inside={run.origin_run ? lines.names.agentName(run.origin_run) : undefined}
                  lines={lines}
                />
              ))}
        </div>
      )}
      <PanelListFooter query={query} loaded={runs.length} total={total} />
    </>
  );
}

const EVERY_LAUNCH: AgentsAsked = { search: "", filter: "all" };

function SavedConversationAgents({
  conversationId,
  active,
  dispatch,
}: {
  conversationId: string;
  active: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<AgentsFilter>("all");
  const typed = search.trim();
  // The search asks once the typing pauses; clearing it asks at once.
  const settled = useDebouncedValue(typed);
  const summary = useConversationRunsSummary(conversationId, active);
  const large = (summary.data?.total ?? 0) > LARGE_LIST;
  // Without its toolbar, nothing would show or undo a search.
  const asked = large ? { search: typed && settled, filter } : EVERY_LAUNCH;
  const read = useConversationRuns(conversationId, active, asked);
  const lines: AgentLines = {
    ...useConversationAgentLines(active),
    onOpen: ({ id }) => dispatch({ type: "open-page", page: { kind: "agent", id } }),
  };
  const shown = readShown(read.query);
  // No row kept from the search before says nothing of this one.
  const waiting = read.query.isPlaceholderData && read.runs.length === 0;
  return (
    <div>
      {large ? (
        <PanelListToolbar<AgentsFilter>
          search={search}
          onSearchChange={setSearch}
          searchLabel={t("context.agents.search")}
          filter={filter}
          onFilterChange={setFilter}
          filters={[
            { value: "all", label: t("context.agents.filter.all") },
            { value: "going", label: t("context.agents.filter.going") },
            { value: "failed", label: t("context.agents.filter.failed") },
          ]}
        />
      ) : null}
      {shown === "error" ? (
        <ErrorState error={read.query.error} compact />
      ) : shown === "pending" || waiting || readShown(summary) === "pending" ? (
        // Not answered, held while the panel is closed, or not known to be a large list yet.
        <AgentsSkeleton launches={read.launches} large={large} />
      ) : (
        <AgentRows read={read} asked={asked} large={large} sum={summary.data} lines={lines} />
      )}
    </div>
  );
}

/**
 * The agents of a conversation: a line for each it launched, its sub-agents under it once unfolded.
 * A large list is searched and filtered over every level; another conversation starts anew.
 */
export function ConversationAgents({
  conversationId,
  ...props
}: {
  conversationId: string | null;
  active: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  if (!conversationId) {
    return <EmptyState message={t("context.unsaved")} icon={LayersIcon} compact />;
  }
  return (
    <SavedConversationAgents key={conversationId} conversationId={conversationId} {...props} />
  );
}
