// SPDX-License-Identifier: Apache-2.0

import { Fragment, useId, type Dispatch, type ReactNode, type RefObject } from "react";
import { ChevronRightIcon, LayersIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { ACTIVITY_CONTENT_CLASS } from "@appstrate/ui/transcript/activity-line";
import { runStatusLabel } from "@appstrate/ui/transcript/run-call";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { EmptyState, ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { PackageIcon } from "../../components/package-icon";
import { isCostKnown, totalRunCost } from "../../components/run-cost";
import { RunCostReadout } from "../../components/run-cost-readout";
import { RunDuration } from "../../components/run-duration";
import { RunProvenanceBadges } from "../../components/run-provenance-badges";
import { RunsReadError } from "../../components/runs-read-error";
import { SpaceTilesOf } from "../../components/space-name";
import { SubRunsPill } from "../../components/sub-runs-pill";
import { UnfoldLead } from "../../components/unfold-lead";
import type { RunAgentIdentity } from "../../hooks/use-run-agent-identity";
import type { TreeRun } from "../../hooks/use-run-tree";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useUnfoldedRuns } from "../../hooks/use-unfolded-runs";
import { describeAgentsCount, type ConversationAgentsSum } from "../../lib/conversation-agents";
import { isInFlight } from "../../lib/run-timeline";
import type { UnfoldedRow } from "../../lib/run-tree";
import { runReference, shownRunNumber } from "../../lib/run-title";
import { describeSubRuns } from "../../lib/sub-runs";
import { AgentDetail } from "./conversation-agent-detail";
import type { ConversationSidebarAction, OpenAgent } from "./conversation-sidebar-state";
import {
  readShown,
  useConversationAgentNames,
  useConversationRuns,
} from "./use-conversation-lists";
import { useFocusAtOpening, useOpenItem } from "./use-open-item";

const SUB_AGENTS = "chat:transcript.run.subAgents";

type ListedAgent = UnfoldedRow<TreeRun>;

/** A line's box: the room before its tile, then two lines of text. */
const LINE_CLASS = "flex min-h-13 items-center gap-1.5 py-1.5 pr-4 pl-2";

/** The line over a tab's list, saying what the whole of it comes to. */
const HEAD_CLASS =
  "text-muted-foreground flex min-h-10 flex-wrap items-center justify-between gap-x-3 border-b px-4 py-1.5 text-xs";

/** How an agent ended, or that it goes, as a glyph; the word is said beside it. */
export function AgentStatusIcon({ run }: { run: Pick<TreeRun, "status" | "unread"> }) {
  return (
    <span className="relative flex">
      <RunStatusIcon status={run.status} className="size-4" />
      {run.unread ? (
        <span className="bg-destructive absolute -top-1 -right-1 size-1.5 rounded-full" />
      ) : null}
    </span>
  );
}

/** « terminé · 8 min 05 s · 4 outils · 0,17 $ »: a part not known is left out. */
function AgentFacts({ run }: { run: TreeRun }) {
  const { t } = useTranscriptWords();
  const spent = totalRunCost(run);
  const going = isInFlight(run);
  const timed = going ? run.started_at !== null : !!run.duration;
  const parts: [string, ReactNode][] = [["status", runStatusLabel(t, run.status)]];
  if (timed) {
    parts.push([
      "duration",
      <RunDuration status={run.status} startedAt={run.started_at} duration={run.duration} />,
    ]);
  }
  // In flight, nothing reads the row again at each call: its detail would list more.
  if (!going && run.tool_call_count) {
    parts.push(["tools", t("transcript.run.tools", { count: run.tool_call_count })]);
  }
  if (isCostKnown(spent)) {
    parts.push([
      "cost",
      // Over the line's trigger: its caveat is a control of its own.
      <span className="pointer-events-auto">
        <RunCostReadout {...spent} />
      </span>,
    ]);
  }
  // A line too narrow breaks between two parts, never inside one.
  return parts.map(([key, part], index) => (
    <Fragment key={key}>
      <span className="whitespace-nowrap">
        {part}
        {index < parts.length - 1 ? " ·" : null}
      </span>{" "}
    </Fragment>
  ));
}

/**
 * One agent: its line opens its detail under it, the chevron before it unfolds its sub-agents.
 * Two controls side by side, the first covering the line behind what it says.
 */
function AgentLine({
  agent: { run, level },
  name,
  identity,
  spanning,
  open,
  focusAtOpening,
  unfold,
  onOpenChange,
  children,
}: {
  agent: ListedAgent;
  name: string;
  identity: RunAgentIdentity;
  /** The list spans several spaces: the line shows its own. */
  spanning: boolean;
  open: boolean;
  focusAtOpening: RefObject<Element | null>;
  unfold: { open: boolean; onToggle: () => void };
  onOpenChange: (open: boolean) => void;
  /** The detail, drawn once open. */
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const factsId = useId();
  const openItem = useOpenItem(open, focusAtOpening);
  const number = shownRunNumber(run);
  const label = [
    runReference(name, run),
    level > 0 && t("context.agents.level", { level }),
    run.sub_runs != null && describeSubRuns(run.sub_runs, t, SUB_AGENTS).sentence,
  ];

  return (
    <Collapsible {...openItem} open={open} onOpenChange={onOpenChange}>
      <div className={cn("relative isolate", LINE_CLASS)}>
        <CollapsibleTrigger
          aria-label={label.filter(Boolean).join(", ")}
          aria-describedby={factsId}
          className="hover:bg-muted/50 focus-visible:ring-ring absolute inset-0 z-0 transition-colors focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
        />
        <span className="pointer-events-none relative z-10 flex shrink-0 [&>button]:pointer-events-auto">
          <UnfoldLead
            level={level}
            unfold={
              run.sub_runs == null
                ? undefined
                : { label: t("context.agents.subAgentsOf", { agent: name }), ...unfold }
            }
            leaf={
              <ChevronRightIcon
                className={cn(
                  "text-muted-foreground size-4 transition-transform",
                  open && "rotate-90",
                )}
              />
            }
          />
        </span>
        <div className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-3">
          <PackageIcon
            type="agent"
            id={run.packageId ?? name}
            name={name}
            icon={identity.icon}
            color={identity.color}
            className="size-8 rounded-lg"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex h-5 min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-sm font-medium">
                {name}
                {number !== null ? (
                  <span className="text-muted-foreground font-normal"> #{number}</span>
                ) : null}
              </span>
              <span className="ml-auto flex shrink-0 items-center gap-2">
                {run.sub_runs == null ? <RunProvenanceBadges run={run} /> : null}
                <SubRunsPill subRuns={run.sub_runs} inPanel />
                {spanning ? (
                  <span className="text-muted-foreground flex text-xs">
                    <SpaceTilesOf spaceIds={[run.spaceId]} tilesOnly interactive={false} />
                  </span>
                ) : null}
                <AgentStatusIcon run={run} />
              </span>
            </div>
            <div id={factsId} className="text-muted-foreground min-h-4 min-w-0 text-xs leading-4">
              {/* Beside the pill, they would leave a phone's line no room for the name. */}
              {run.sub_runs != null ? (
                <span className="mr-1.5 inline-flex gap-1 align-middle empty:hidden">
                  <RunProvenanceBadges run={run} />
                </span>
              ) : null}
              <AgentFacts run={run} />
            </div>
          </div>
        </div>
      </div>
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** Lines on their way: the room of the chevron, the tile, two lines of text. */
function AgentLinesSkeleton({ widths, level = 0 }: { widths: readonly string[]; level?: number }) {
  return widths.map((width) => (
    <div key={width} className={LINE_CLASS}>
      <UnfoldLead level={level} />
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

const SKELETON_WIDTHS = ["w-32", "w-40", "w-28"] as const;

function AgentsSkeleton() {
  return (
    <Waiting>
      <div className={HEAD_CLASS}>
        <SkeletonLine className="w-28" />
        <SkeletonLine className="w-12" />
      </div>
      <div className="py-1">
        <AgentLinesSkeleton widths={SKELETON_WIDTHS} />
      </div>
    </Waiting>
  );
}

/** How many agents the conversation has in all, how many still go, and what they cost together. */
function AgentsHead({
  sum,
  launched,
  total,
}: {
  sum: ConversationAgentsSum;
  /** The agents the list holds of the `total` the conversation launched itself. */
  launched: number;
  total: number;
}) {
  const { t } = useTranslation(["chat", "agents"]);
  const going = sum.active > 0;
  return (
    <div className={HEAD_CLASS}>
      <p className="first-letter:uppercase">
        {describeAgentsCount(sum, t)}
        {going ? `, ${t("agents:runs.subRunsActive", { count: sum.active })}` : null}
      </p>
      {isCostKnown(sum) ? (
        <p className="tabular-nums">
          <RunCostReadout cost={sum.cost} pricingStatus={sum.pricingStatus} inFlight={going} />
          {going ? ` ${t("agents:run.tree.soFar")}` : null}
        </p>
      ) : null}
      {sum.whole ? null : (
        <p className="basis-full">{t("context.agents.partial", { shown: launched, total })}</p>
      )}
    </div>
  );
}

/**
 * The agents a conversation launched, as a tree: a line each, its sub-agents under it once
 * unfolded, the one the panel holds open (`open`) showing its detail. A tree is read for an agent
 * unfolded or open, a transcript for the open one, and neither while the panel is closed.
 */
export function ConversationAgents({
  conversationId,
  active,
  open,
  missing,
  dispatch,
  onShowInThread,
}: {
  conversationId: string | null;
  active: boolean;
  open: OpenAgent | null;
  /** "See in the thread" found no line for the open agent. */
  missing: boolean;
  dispatch: Dispatch<ConversationSidebarAction>;
  onShowInThread: (runId: string) => void;
}) {
  const { t } = useTranslation("chat");
  const { query, runs, total, sum, spanning } = useConversationRuns(conversationId, active);
  const { agentName, identityOf } = useConversationAgentNames(active && !!conversationId);
  const focusAtOpening = useFocusAtOpening(open?.id ?? null);
  // An agent the panel opens on (from the summary, back from a file) shows with its sub-agents.
  const unfolding = useUnfoldedRuns(runs, {
    enabled: active,
    initial: open ? [...open.above, open.id] : [],
  });

  if (!conversationId) {
    return <EmptyState message={t("context.unsaved")} icon={LayersIcon} compact />;
  }
  const read = readShown(query);
  if (read === "error") return <ErrorState error={query.error} compact />;
  // Pending covers a read not yet answered and one held while the panel is closed.
  if (read === "pending") return <AgentsSkeleton />;
  if (runs.length === 0) {
    return <EmptyState message={t("context.agents.empty")} icon={LayersIcon} compact />;
  }

  const trees = runs.map((root) => {
    const below = unfolding?.below(root);
    const agents: (ListedAgent & { held?: EnrichedRun })[] = [
      { run: root, level: 0, above: [], held: root },
      ...(below?.rows ?? []),
    ];
    return { id: root.id, agents, loading: below?.loading ?? 0, failure: below?.failure };
  });
  const backLabel = (from: NonNullable<OpenAgent["from"]>) => {
    if (from === "summary") return t("context.backToSummary");
    const opener = trees.flatMap(({ agents }) => agents).find(({ run }) => run.id === from.id);
    return opener
      ? t("context.backToNamedAgent", { agent: agentName(opener.run) })
      : t("context.backToAgent");
  };
  const back = open?.from && {
    label: backLabel(open.from),
    onClick: () => dispatch({ type: "back" }),
  };
  const fold = () => dispatch({ type: "close-item" });

  const setOpen = ({ run, above }: ListedAgent, next: boolean) => {
    // Its sub-agents show with its detail and go when it is folded, not when another opens.
    if (unfolding && unfolding.isUnfolded(run.id) !== next) unfolding.toggle(run.id);
    if (!next) return fold();
    const underOpen = open !== null && above[above.length - 1] === open.id;
    dispatch({
      type: "show-item",
      item: { kind: "run", id: run.id, above },
      from: underOpen ? "agent" : undefined,
    });
  };
  const toggleBelow = (runId: string) => {
    // The open agent goes with the branch it is on.
    if (open?.above.includes(runId) && unfolding?.isUnfolded(runId)) fold();
    unfolding?.toggle(runId);
  };

  return (
    <>
      <AgentsHead sum={sum} launched={runs.length} total={total} />
      <div className="py-1">
        {trees.map(({ id, agents, loading, failure }) => (
          <Fragment key={id}>
            {agents.map((agent) => {
              const { run, held } = agent;
              const isOpen = run.id === open?.id;
              return (
                <AgentLine
                  key={run.id}
                  agent={agent}
                  name={agentName(run)}
                  identity={identityOf(run)}
                  spanning={spanning}
                  open={isOpen}
                  focusAtOpening={focusAtOpening}
                  unfold={{
                    open: unfolding?.isUnfolded(run.id) ?? false,
                    onToggle: () => toggleBelow(run.id),
                  }}
                  onOpenChange={(next) => setOpen(agent, next)}
                >
                  <AgentDetail
                    run={run}
                    held={held}
                    active={active}
                    named={spanning}
                    // A detail still closing is drawn too: these are the open agent's.
                    back={isOpen ? back : undefined}
                    thread={
                      held
                        ? { missing: isOpen && missing, onShow: () => onShowInThread(run.id) }
                        : undefined
                    }
                    onSelectFile={(file) => dispatch({ type: "show-file", file, from: "agents" })}
                  />
                </AgentLine>
              );
            })}
            {loading > 0 ? (
              <Waiting>
                <AgentLinesSkeleton widths={SKELETON_WIDTHS.slice(0, loading)} level={1} />
              </Waiting>
            ) : null}
            {failure ? (
              <div className="px-4 py-1.5">
                <RunsReadError message={t("context.agents.subAgentsError")} {...failure} />
              </div>
            ) : null}
          </Fragment>
        ))}
      </div>
    </>
  );
}
