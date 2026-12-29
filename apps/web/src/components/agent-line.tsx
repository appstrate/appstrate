// SPDX-License-Identifier: Apache-2.0

/** An agent at work or done, wherever a list or a band names it: its tile, its name, where it stands. */

import { Fragment, useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { RunStatus } from "@appstrate/core/run-status";
import type { RelatedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { isFailedRunStatus, runStatusLabel } from "@appstrate/ui/transcript/run-call";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import type { useRunAgentIdentity } from "../hooks/use-run-agent-identity";
import type { useRunAgentName } from "../hooks/use-run-agent-name";
import { useTranscriptWords } from "../hooks/use-run-transcript";
import type { TreeRun } from "../hooks/use-run-tree";
import { AGENT_LINE_CLASS, agentGoes, agentLinePadding } from "../lib/agent-line";
import { isInFlight } from "../lib/run-timeline";
import { runReference, shownRunNumber } from "../lib/run-title";
import { describePreviousTurn } from "../lib/run-turns";
import { shownRunStatus } from "../lib/shown-run-status";
import { describeSubRuns } from "../lib/sub-runs";
import { PackageIcon } from "./package-icon";
import { describeRunCost, isCostKnown, totalRunCost } from "./run-cost";
import { RunCostReadout } from "./run-cost-readout";
import { RunDuration } from "./run-duration";
import { RowSpaceTile } from "./run-row";
import { SpaceNameOf } from "./space-name";
import { UnfoldLead } from "./unfold-lead";

/** What names, places and draws the agents of a list. */
export interface AgentNames {
  /** Each line names its space. */
  spanning: boolean;
  agentName: ReturnType<typeof useRunAgentName>;
  identityOf: ReturnType<typeof useRunAgentIdentity>;
}

type OpenedRun = Pick<RelatedRun, "id" | "packageId" | "spaceId" | "runNumber">;

/** What opens an agent: a press, or the address of its page, where it has one. */
export type AgentOpening =
  | { onOpen: (run: OpenedRun) => void; hrefOf?: undefined }
  | { onOpen?: undefined; hrefOf: (run: OpenedRun) => string | undefined };

function OpenAgent({
  run,
  opening,
  children,
  ...control
}: {
  run: OpenedRun;
  opening: AgentOpening;
  children?: ReactNode;
  className: string;
  title?: string;
  "aria-label": string;
  "aria-describedby"?: string;
}) {
  const { onOpen, hrefOf } = opening;
  if (onOpen) {
    return (
      <button type="button" onClick={() => onOpen(run)} {...control}>
        {children}
      </button>
    );
  }
  const href = hrefOf(run);
  if (!href) return children;
  return (
    <Link to={href} state={{ runNumber: run.runNumber }} {...control}>
      {children}
    </Link>
  );
}

const PAGE_TONE: Partial<Record<RunStatus, string>> = {
  running: "text-primary",
  success: "text-success",
  input_required: "text-warning",
  failed: "text-destructive",
  timeout: "text-destructive",
};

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
  opening,
  onPage = false,
  inside,
  spaced = false,
}: {
  run: TreeRun;
  /** The agent and its number (`runReference`). */
  name: string;
  opening: AgentOpening;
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
  const treeGoes = below && agentGoes(run);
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
      <OpenAgent
        run={previous}
        opening={opening}
        aria-label={`${name} ${follows}`}
        // Over the line's button. The line cuts what it holds: the outline stands inside.
        className="focus-visible:outline-ring pointer-events-auto inline-block rounded-sm first-letter:lowercase hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        {follows}
      </OpenAgent>,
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

/** An agent's tile: `size-8` leading its line, larger over its page. */
export function AgentTile({
  run,
  names: { agentName, identityOf },
  className = "size-8",
}: {
  run: TreeRun;
  names: Pick<AgentNames, "agentName" | "identityOf">;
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
  names,
  opening,
  unfold,
}: {
  run: TreeRun;
  level?: number;
  /** Some line of the list has a chevron: this one keeps its room. */
  gutter?: boolean;
  /** The agent that launched it, where the list does not show it. */
  inside?: string | undefined;
  names: AgentNames;
  opening: AgentOpening;
  unfold?: { label: string; open: boolean; onToggle: () => void } | undefined;
}) {
  const factsId = useId();
  const name = names.agentName(run);
  const number = shownRunNumber(run);
  const reference = runReference(name, run);
  return (
    <div className={cn("relative isolate", AGENT_LINE_CLASS, agentLinePadding(gutter))}>
      <OpenAgent
        run={run}
        opening={opening}
        aria-label={reference}
        title={reference}
        aria-describedby={factsId}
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
              <AgentFacts run={run} name={reference} opening={opening} inside={inside} />
            </span>
            {names.spanning ? <RowSpaceTile spaceId={run.spaceId} /> : null}
          </div>
        </div>
        <span className="relative flex shrink-0">
          <RunStatusIcon status={shownRunStatus(run)} className="size-4" />
          {run.unread ? (
            <span className="bg-destructive absolute -top-1 -right-1 size-1.5 rounded-full" />
          ) : null}
        </span>
      </div>
    </div>
  );
}
