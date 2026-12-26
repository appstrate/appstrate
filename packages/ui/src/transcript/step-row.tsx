// SPDX-License-Identifier: Apache-2.0

import * as React from "react";
import {
  AlertTriangleIcon,
  BellRingIcon,
  CircleAlertIcon,
  ClockIcon,
  FileOutputIcon,
  FileUpIcon,
  GitBranchIcon,
  InfoIcon,
  ListCollapseIcon,
  RefreshCwIcon,
  RepeatIcon,
  RocketIcon,
  SettingsIcon,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../cn.ts";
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
} from "./activity-line.tsx";
import { stepText, type StepItem, type StepsBlock } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

const STEP_ICONS: Record<string, LucideIcon> = {
  compaction: ListCollapseIcon,
  warning: AlertTriangleIcon,
  error: CircleAlertIcon,
  retry: RefreshCwIcon,
  deadline: ClockIcon,
  reprompt: RepeatIcon,
  output: FileOutputIcon,
  file_published: FileUpIcon,
  runtime_ready: RocketIcon,
  child_run_ended: GitBranchIcon,
  child_run_alert: BellRingIcon,
};

/** The steps whose detail is one or more sentences to read whole, not cut at the line's end. */
const WRAPPED_STEPS: ReadonlySet<string> = new Set(["deadline", "warning"]);

/** A system step on its line: its label, what it says, in the colour of its level. */
export function StepRow({ item }: { item: StepItem }) {
  const { t } = useTranscriptText();
  const { label, detail } = stepText(item.step, t);
  const level = item.step.level;
  const wrapped = WRAPPED_STEPS.has(item.step.type);
  const Icon =
    STEP_ICONS[item.step.type] ??
    (level === "error" ? CircleAlertIcon : level === "warn" ? AlertTriangleIcon : InfoIcon);
  return (
    <ActivityLine
      lead={<Icon aria-hidden />}
      className={cn(
        // As tall as its sentence, never less than a line.
        wrapped && "desktop-pointer:h-auto desktop-pointer:min-h-8 h-auto min-h-10 py-1",
        level === "error" && "text-destructive",
        level === "warn" && "text-amber-600 dark:text-amber-500",
      )}
    >
      <ActivityLabel className={detail && "shrink-0"}>{label}</ActivityLabel>
      {detail ? (
        <span
          className={cn(
            "min-w-0 text-xs",
            wrapped ? "break-words whitespace-pre-line" : "truncate",
          )}
        >
          {detail}
        </span>
      ) : null}
    </ActivityLine>
  );
}

/** Consecutive system steps under one line, « 3 étapes système », their lines on a rail once open. */
export function StepsGroup({
  block,
  open,
  onOpenChange,
  renderItem,
}: {
  block: StepsBlock;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  renderItem: (item: StepItem) => React.ReactNode;
}) {
  const { t } = useTranscriptText();
  const types = [...new Set(block.items.map((item) => stepText(item.step, t).label))];
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className={ACTIVITY_BLOCK_CLASS}>
      <ActivityLine lead={<SettingsIcon aria-hidden />}>
        <CollapsibleTrigger render={<ActivityTrigger />}>
          <ActivityLabel>{t("transcript.steps", { count: block.items.length })}</ActivityLabel>
          <ActivityChevron />
        </CollapsibleTrigger>
        <ActivityId>{types.join(" · ")}</ActivityId>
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
