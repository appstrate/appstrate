// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { SparklesIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_BLOCK_CLASS,
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
  ActivityId,
  ActivityLabel,
  ActivityLine,
  ActivityRail,
  ActivityTrigger,
  FailedGlyph,
} from "./activity-line.tsx";
import { SubjectStack, type AgentGlyph } from "./subject-glyph.tsx";
import {
  activityCounts,
  activityFacts,
  activityStep,
  type ActivityBlock,
  type ActivityItem,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

export interface ActivityGroupProps {
  block: ActivityBlock;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Draws one of its steps (a reasoning, a call, calls being written) on the rail. */
  renderItem: (item: ActivityItem) => React.ReactNode;
  /** The activity is what the transcript is on now: its line names the step in progress. */
  running: boolean;
  /** Replaces the line's lead (the chat's status region while it runs; nothing once settled). */
  lead?: React.ReactNode;
  /** After the label while it runs (the chat's clock). */
  runningTrailing?: React.ReactNode;
  /** What stays in view under the line whatever the fold (a connect card, a created package). */
  breakout?: React.ReactNode;
  agentGlyph?: AgentGlyph | undefined;
}

/**
 * An activity: one line that names the step in progress while it runs, then counts its calls
 * (« 3 consultations · 1 action ») or names its reasoning, its failures, the calls it handed to the
 * application, the subjects it acted on; its steps on a rail under it once open. A reasoning alone
 * that says nothing past its first line is that line, with nothing to open. What it keeps in view
 * (`breakout`) follows the line in one place of the tree, whatever the line becomes, so it never
 * remounts.
 */
export function ActivityGroup({
  block,
  open,
  onOpenChange,
  renderItem,
  running,
  lead,
  runningTrailing,
  breakout,
  agentGlyph,
}: ActivityGroupProps) {
  const { t } = useTranscriptText();
  const facts = activityFacts(block.items);
  const step = running ? activityStep(block.items, t) : undefined;
  const leadNode = lead === undefined ? <SparklesIcon aria-hidden /> : lead;
  const settledLabel =
    facts.calls === 0 ? facts.title || t("reasoning.done") : activityCounts(t, facts);
  const label = step ? (
    <>
      <ActivityLabel active>{step.label}</ActivityLabel>
      {step.idText ? <ActivityId>{step.idText}</ActivityId> : null}
      {runningTrailing}
    </>
  ) : (
    <ActivityLabel>{settledLabel}</ActivityLabel>
  );
  const failures =
    facts.failed > 0 ? (
      <span className="text-destructive inline-flex shrink-0 items-center gap-1 text-xs">
        <FailedGlyph />
        {t("tool.reads.failed", { count: facts.failed })}
      </span>
    ) : null;

  const line =
    facts.calls === 0 && !facts.saysMore ? (
      <ActivityLine lead={leadNode}>{label}</ActivityLine>
    ) : (
      <Collapsible open={open} onOpenChange={onOpenChange}>
        {/* The lead is a sibling of the trigger: a live region inside a button is not exposed. */}
        <ActivityLine lead={leadNode}>
          <CollapsibleTrigger render={<ActivityTrigger />}>
            {label}
            <ActivityChevron />
          </CollapsibleTrigger>
          {!running && facts.subjects.length > 0 ? (
            <SubjectStack subjects={facts.subjects} agentGlyph={agentGlyph} />
          ) : null}
          {failures}
          {facts.handedOver > 0 ? (
            <span className="shrink-0 text-xs">
              {t("tool.handedOver", { count: facts.handedOver })}
            </span>
          ) : null}
        </ActivityLine>
        <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
          <ActivityRail>
            {block.items.map((item) => (
              <React.Fragment key={item.id}>{renderItem(item)}</React.Fragment>
            ))}
          </ActivityRail>
        </CollapsibleContent>
      </Collapsible>
    );

  return (
    <div className={ACTIVITY_BLOCK_CLASS}>
      {line}
      {breakout}
    </div>
  );
}
