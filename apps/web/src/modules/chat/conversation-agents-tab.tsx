// SPDX-License-Identifier: Apache-2.0

import { Fragment, useId, type ReactNode, type RefObject } from "react";
import { ChevronRightIcon, LayersIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ACTIVE_RUN_STATUSES, type EnrichedRun } from "@appstrate/shared-types";
import { RunLine } from "@appstrate/module-chat/run-line";
import { cn } from "@appstrate/ui/cn";
import { ACTIVITY_CONTENT_CLASS } from "@appstrate/ui/transcript/activity-line";
import { runStatusLabel } from "@appstrate/ui/transcript/run-call";
import { Button } from "@appstrate/ui/components/button";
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
import { totalRunCost } from "../../components/run-cost";
import { RunCostReadout } from "../../components/run-cost-readout";
import { RunDuration } from "../../components/run-duration";
import { RunProvenanceBadges } from "../../components/run-provenance-badges";
import { SpaceTilesOf } from "../../components/space-name";
import { SubRunsPill } from "../../components/sub-runs-pill";
import { UnfoldLead } from "../../components/unfold-lead";
import type { TreeRun } from "../../hooks/use-run-tree";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useUnfoldedRuns } from "../../hooks/use-unfolded-runs";
import {
  describeAgentsCount,
  withAbove,
  type ConversationAgentsSum,
} from "../../lib/conversation-agents";
import { errorMessage } from "../../lib/mutation-error";
import { runReference, shownRunNumber } from "../../lib/run-title";
import { describeSubRuns } from "../../lib/sub-runs";
import { AgentDetail } from "./conversation-agent-detail";
import type { StoredSidebarFile } from "./conversation-sidebar-state";
import {
  readShown,
  useConversationAgentNames,
  useConversationRuns,
} from "./use-conversation-lists";
import { useFocusAtOpening, useOpenItem } from "./use-open-item";

const ACTIVE = ACTIVE_RUN_STATUSES as ReadonlySet<string>;

const SUB_AGENTS = "chat:transcript.run.subAgents";

type ListedAgent = ReturnType<typeof withAbove<TreeRun>>[number];

/** A line's box: the room before its tile, then the two lines of `RunLine`. */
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
  const { cost, pricingStatus, inFlight } = totalRunCost(run);
  const going = ACTIVE.has(run.status);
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
  if (cost !== null || pricingStatus === "unpriced") {
    parts.push([
      "cost",
      // Over the line's trigger: its caveat is a control of its own.
      <span className="pointer-events-auto">
        <RunCostReadout cost={cost} pricingStatus={pricingStatus} inFlight={inFlight} />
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
  identity: { icon?: string | null; color?: string | null } | undefined;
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
        <RunLine
          className="pointer-events-none relative z-10 flex-1"
          tile={
            <PackageIcon
              type="agent"
              id={run.packageId ?? name}
              name={name}
              icon={identity?.icon}
              color={identity?.color}
              className="size-8 rounded-lg"
            />
          }
          name={
            <>
              {name}
              {number !== null ? (
                <span className="text-muted-foreground font-normal"> #{number}</span>
              ) : null}
            </>
          }
          trailing={
            <>
              {run.sub_runs == null ? <RunProvenanceBadges run={run} /> : null}
              <SubRunsPill subRuns={run.sub_runs} noun={SUB_AGENTS} />
              {spanning ? (
                <span className="text-muted-foreground flex text-xs">
                  <SpaceTilesOf spaceIds={[run.spaceId]} tilesOnly interactive={false} />
                </span>
              ) : null}
              <AgentStatusIcon run={run} />
            </>
          }
          sub={
            <span id={factsId}>
              {/* Beside the pill, they would leave a phone's line no room for the name. */}
              {run.sub_runs != null ? (
                <span className="mr-1.5 inline-flex gap-1 align-middle empty:hidden">
                  <RunProvenanceBadges run={run} />
                </span>
              ) : null}
              <AgentFacts run={run} />
            </span>
          }
        />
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
  const { t } = useTranslation("chat");
  const known = sum.cost !== null || sum.pricingStatus === "unpriced";
  return (
    <div className={HEAD_CLASS}>
      <p className="first-letter:uppercase">
        {describeAgentsCount(sum, t)}
        {sum.active > 0 ? `, ${t("context.agents.active", { count: sum.active })}` : null}
      </p>
      {known ? (
        <p className="tabular-nums">
          <RunCostReadout
            cost={sum.cost}
            pricingStatus={sum.pricingStatus}
            inFlight={sum.inFlight}
          />
          {sum.inFlight ? ` ${t("context.agents.soFar")}` : null}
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
  origin,
  missing,
  onOpen,
  onClose,
  onBack,
  onShowInThread,
  onSelectFile,
}: {
  conversationId: string | null;
  active: boolean;
  open: { id: string; above: readonly string[] } | null;
  /** Where the open agent was opened from: `"summary"`, an agent's id, or its own line (null). */
  origin: string | null;
  /** "See in the thread" found no line for the open agent. */
  missing: boolean;
  /** `from` the open agent, whose sub-agent this one is. */
  onOpen: (agent: { id: string; above: readonly string[] }, from?: "agent") => void;
  onClose: () => void;
  onBack: () => void;
  onShowInThread: (runId: string) => void;
  onSelectFile: (file: StoredSidebarFile) => void;
}) {
  const { t } = useTranslation(["chat", "common"]);
  const { query, runs, total, sum, spanning } = useConversationRuns(conversationId, active);
  const { agentName, agentOf } = useConversationAgentNames(active && !!conversationId);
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
      ...withAbove(root.id, below?.rows ?? []),
    ];
    return { id: root.id, agents, loading: below?.loading ?? 0, failure: below?.failure };
  });
  const from = trees.flatMap(({ agents }) => agents).find(({ run }) => run.id === origin)?.run;
  const back = origin && {
    label:
      origin === "summary"
        ? t("context.backToSummary")
        : from
          ? t("context.backToNamedAgent", { agent: agentName(from) })
          : t("context.backToAgent"),
    onClick: onBack,
  };

  const setOpen = ({ run, above }: ListedAgent, next: boolean) => {
    // Its sub-agents show with its detail and go when it is folded, not when another opens.
    if (unfolding && unfolding.isUnfolded(run.id) !== next) unfolding.toggle(run.id);
    if (next)
      onOpen(
        { id: run.id, above },
        open && above[above.length - 1] === open.id ? "agent" : undefined,
      );
    else onClose();
  };
  const toggleBelow = (runId: string) => {
    // The open agent goes with the branch it is on.
    if (open?.above.includes(runId) && unfolding?.isUnfolded(runId)) onClose();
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
                  identity={agentOf(run)}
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
                    back={(isOpen && back) || undefined}
                    thread={
                      held
                        ? { missing: isOpen && missing, onShow: () => onShowInThread(run.id) }
                        : undefined
                    }
                    onSelectFile={onSelectFile}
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
              <div role="alert" className="flex flex-wrap items-center gap-x-3 px-4 py-1.5 text-sm">
                <span>
                  {t("context.agents.subAgentsError")} {errorMessage(failure.error)}
                </span>
                <Button
                  variant="link"
                  size="sm"
                  className="desktop-pointer:h-8 h-10 px-0"
                  onClick={failure.retry}
                >
                  {t("common:btn.retry")}
                </Button>
              </div>
            ) : null}
          </Fragment>
        ))}
      </div>
    </>
  );
}
