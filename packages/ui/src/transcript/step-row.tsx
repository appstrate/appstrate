// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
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
  type LucideIcon,
} from "lucide-react";
import { ActivityLabel, ActivityLine, ActivityOpening } from "./activity-line.tsx";
import { Said, TextBlock } from "./message-block.tsx";
import { stepText, type StepItem } from "./transcript-rows.ts";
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

/** A system step on its line: its label, what it says, in the colour of its level. */
export function StepRow({
  item,
  onOpen,
  trailing,
}: {
  item: StepItem;
  /** What it says opens elsewhere: the line is a button calling it. */
  onOpen?: (() => void) | undefined;
  /** At its line's end; a sentence read whole has none. */
  trailing?: ReactNode;
}) {
  const { t } = useTranscriptText();
  const { type, level } = item.step;
  const { label, detail } = stepText(item.step, t);
  const Icon =
    STEP_ICONS[type] ??
    (level === "error" ? CircleAlertIcon : level === "warn" ? AlertTriangleIcon : InfoIcon);
  const tone =
    level === "error"
      ? "text-destructive"
      : level === "warn"
        ? "text-amber-600 dark:text-amber-500"
        : "text-muted-foreground";
  // Sentences, read whole. A warning's says that it is one; a deadline's may be what the agent was told.
  if (detail && (type === "warning" || type === "deadline")) {
    const text = <p className="break-words whitespace-pre-line">{detail}</p>;
    return (
      <TextBlock icon={Icon} className={tone} iconClassName={tone}>
        {type === "warning" ? (
          <Said label={label} onOpen={onOpen}>
            {text}
          </Said>
        ) : (
          <div className="min-w-0">
            <p className="font-medium">
              {onOpen ? (
                <button type="button" onClick={onOpen}>
                  {label}
                </button>
              ) : (
                label
              )}
            </p>
            {text}
          </div>
        )}
      </TextBlock>
    );
  }
  return (
    <ActivityLine lead={<Icon aria-hidden />} className={tone}>
      <ActivityOpening onOpen={onOpen}>
        <ActivityLabel className={detail && "shrink-0"}>{label}</ActivityLabel>
        {detail ? <span className="min-w-0 truncate text-xs">{detail}</span> : null}
      </ActivityOpening>
      {trailing}
    </ActivityLine>
  );
}
