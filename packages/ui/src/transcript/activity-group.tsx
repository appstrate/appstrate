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
import { Spark } from "./spark.tsx";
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
  /** The activity is what the transcript is on now: its line shimmers and names the step in progress. */
  running: boolean;
  /** The loader ends its line. */
  loader?: boolean | undefined;
  /** The line leads with an icon; else its label starts on the column's edge. */
  icon?: boolean | undefined;
  /** What stays in view under the line whatever the fold (a connect card, a created package). */
  breakout?: React.ReactNode;
  agentGlyph?: AgentGlyph | undefined;
}

/**
 * An activity: one line that names the step in progress, else counts its calls (« 3 consultations ·
 * 1 action »), and that the model thinks after them, or names its reasoning, its failures, the
 * subjects it acted on; its steps on a rail under it once open. The loader comes last, so that
 * nothing on the line moves as it leaves. A reasoning alone that says nothing past its first line
 * is that line, with nothing to open. What it keeps in view (`breakout`) follows the line in one
 * place of the tree, whatever the line becomes, so it never remounts.
 */
export function ActivityGroup({
  block,
  open,
  onOpenChange,
  renderItem,
  running,
  loader = false,
  icon = false,
  breakout,
  agentGlyph,
}: ActivityGroupProps) {
  const { t } = useTranscriptText();
  const facts = activityFacts(block.items);
  const step = running ? activityStep(block.items, t) : undefined;
  const lead = icon ? <SparklesIcon aria-hidden /> : null;
  const title = (!running && facts.title) || t("reasoning.done");
  const spark = loader ? <Spark /> : null;
  const thinksAfterCalls = running && !step && facts.calls > 0;
  const label = (
    <>
      {thinksAfterCalls ? (
        <ActivityLabel>
          {activityCounts(t, facts)} · <span className="shimmer-text">{t("reasoning.next")}</span>
        </ActivityLabel>
      ) : (
        <ActivityLabel active={running}>
          {step?.label ?? (facts.calls === 0 ? title : activityCounts(t, facts))}
        </ActivityLabel>
      )}
      {step?.idText ? <ActivityId>{step.idText}</ActivityId> : null}
    </>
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
      <ActivityLine lead={lead}>
        {label}
        {spark}
      </ActivityLine>
    ) : (
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <ActivityLine lead={lead}>
          <CollapsibleTrigger render={<ActivityTrigger />}>
            {label}
            <ActivityChevron />
          </CollapsibleTrigger>
          {!running && facts.subjects.length > 0 ? (
            <SubjectStack subjects={facts.subjects} agentGlyph={agentGlyph} />
          ) : null}
          {failures}
          {spark}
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
