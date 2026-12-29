// SPDX-License-Identifier: Apache-2.0

import { useState, type Dispatch } from "react";
import { LayersIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { isFailedRunStatus } from "@appstrate/ui/transcript/run-call";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { AgentLine, type AgentNames } from "../../components/agent-line";
import { EmptyState, ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { isCostKnown, summarySpend } from "../../components/run-cost";
import { RunCostReadout } from "../../components/run-cost-readout";
import { RunsReadError } from "../../components/runs-read-error";
import { UnfoldLead } from "../../components/unfold-lead";
import { useDebouncedValue } from "../../hooks/use-debounced-value";
import { runsBelow, useRunTree, type TreeRun } from "../../hooks/use-run-tree";
import { AGENT_LINE_CLASS, agentGoes, agentLinePadding } from "../../lib/agent-line";
import { toggleValue } from "../../lib/toggle-value";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { LARGE_LIST, PanelGroups, PanelListFooter, PanelListToolbar } from "./panel-list-toolbar";
import {
  readShown,
  useConversationAgent,
  useConversationAgentNames,
  useConversationRuns,
  useConversationRunsSummary,
  type AgentsAsked,
  type AgentsFilter,
} from "./use-conversation-lists";

/** The line over the list, saying what the whole of it comes to. */
const HEAD_CLASS =
  "text-muted-foreground flex min-h-10 flex-wrap items-center justify-between gap-x-3 px-4 pt-2 text-xs";

/** The sub-agents a line unfolds, before the link to its page. */
const UNFOLDED_LINES = 5;

/** What every line of a list of agents is drawn with. */
interface AgentLines {
  names: AgentNames;
  /** Whose sub-agents show. Held by the list: a line that changes group keeps its own. */
  isUnfolded: (runId: string) => boolean;
  onToggle: (runId: string) => void;
  onOpen: (run: Pick<TreeRun, "id">) => void;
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
        names={lines.names}
        opening={{ onOpen: lines.onOpen }}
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
          <SubAgents of={run} level={level + 1} lines={lines} />
        </div>
      ) : null}
    </>
  );
}

const subAgentRank = (run: TreeRun) => (agentGoes(run) ? 0 : isFailedRunStatus(run.status) ? 1 : 2);

/**
 * The agents an agent launched itself: those that go, then those that failed, then the others, each
 * in launch order. Past {@link UNFOLDED_LINES}, a link to its page, which lists them all.
 */
function SubAgents({
  of: parent,
  level,
  lines,
}: {
  of: TreeRun;
  level: number;
  lines: AgentLines;
}) {
  const { t } = useTranslation("chat");
  const total = parent.sub_runs?.total ?? 0;
  const tree = useRunTree(parent.root_run_id ?? parent.id);
  const { rows, loading, failure } = runsBelow(tree, parent, {
    expected: total,
    isUnfolded: () => false,
  });
  const agents = rows.map(({ run }) => run).sort((a, b) => subAgentRank(a) - subAgentRank(b));
  return (
    <>
      {agents.slice(0, UNFOLDED_LINES).map((run) => (
        <AgentBranch key={run.id} run={run} level={level} gutter lines={lines} />
      ))}
      {agents.length > UNFOLDED_LINES ? (
        <div className={cn("flex items-center gap-1.5 pb-1", agentLinePadding(true))}>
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
          <AgentLinesSkeleton count={loading} level={level} gutter />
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
    <div key={width} className={cn(AGENT_LINE_CLASS, agentLinePadding(gutter))}>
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
export function AgentLineOf({ runId, onOpen }: { runId: string; onOpen: AgentLines["onOpen"] }) {
  const { query, run } = useConversationAgent(runId);
  const names = useConversationAgentNames();
  if (run) return <AgentLine run={run} names={names} opening={{ onOpen }} />;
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
          first={{ label: t("context.agents.filter.going"), holds: agentGoes }}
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
                  names={lines.names}
                  opening={{ onOpen: lines.onOpen }}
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
  dispatch,
}: {
  conversationId: string;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<AgentsFilter>("all");
  const typed = search.trim();
  // The search asks once the typing pauses; clearing it asks at once.
  const settled = useDebouncedValue(typed);
  const summary = useConversationRunsSummary(conversationId);
  const large = (summary.data?.total ?? 0) > LARGE_LIST;
  // Without its toolbar, nothing would show or undo a search.
  const asked = large ? { search: typed && settled, filter } : EVERY_LAUNCH;
  const read = useConversationRuns(conversationId, asked);
  const [unfolded, setUnfolded] = useState<string[]>([]);
  const lines: AgentLines = {
    names: useConversationAgentNames(),
    isUnfolded: (runId) => unfolded.includes(runId),
    onToggle: (runId) => setUnfolded((current) => toggleValue(current, runId)),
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
        // Not answered, or not known to be a large list yet.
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
