// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import { SparklesIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_BLOCK_CLASS,
  ACTIVITY_CONTENT_CLASS,
  ActivityChevron,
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
  type ActivityBlock,
  type ReasoningItem,
  type ToolCallItem,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * An activity: one line that counts its calls (« 3 consultations · 1 action ») or names its
 * reasoning, its failures, the subjects it acted on; its steps on a rail under it once open.
 */
export function ActivityGroup({
  block,
  open,
  onOpenChange,
  renderItem,
  agentGlyph,
}: {
  block: ActivityBlock;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Draws one of its steps (a reasoning, a call) on the rail. */
  renderItem: (item: ReasoningItem | ToolCallItem) => React.ReactNode;
  agentGlyph?: AgentGlyph | undefined;
}) {
  const { t } = useTranscriptText();
  const facts = activityFacts(block.items);
  const running = block.items.some((item) =>
    item.kind === "tool" ? item.state === "running" : item.live,
  );
  const counts = activityCounts(t, facts);
  const label =
    facts.calls === 0 ? facts.title || t(running ? "reasoning.running" : "reasoning.done") : counts;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className={ACTIVITY_BLOCK_CLASS}>
      <ActivityLine lead={<SparklesIcon aria-hidden />}>
        <CollapsibleTrigger render={<ActivityTrigger />}>
          <ActivityLabel active={running}>{label}</ActivityLabel>
          <ActivityChevron />
        </CollapsibleTrigger>
        {!running && facts.subjects.length > 0 ? (
          <SubjectStack subjects={facts.subjects} agentGlyph={agentGlyph} />
        ) : null}
        {facts.failed > 0 ? (
          <span className="text-destructive inline-flex shrink-0 items-center gap-1 text-xs">
            <FailedGlyph />
            {t("tool.reads.failed", { count: facts.failed })}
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
}
