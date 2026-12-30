// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { BrainIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { ActivityLabel, ActivityLine, ActivityOpening } from "./activity-line.tsx";
import { FoldedLine } from "./folded-line.tsx";
import { ModelText } from "./model-text.tsx";
import { reasoningSaysMore } from "./reasoning-title.ts";
import { reasoningText, type ReasoningItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** A reasoning's text; a withheld one says so. */
export function ReasoningText({ item, className }: { item: ReasoningItem; className?: string }) {
  const { t } = useTranscriptText();
  return (
    <div className={cn("text-muted-foreground text-sm break-words", className)}>
      {item.redacted ? t("transcript.reasoning.redacted") : <ModelText text={item.content} />}
    </div>
  );
}

/**
 * A reasoning: its first line as its label, the rest under it when it says more. A withheld one
 * says so; one in progress shimmers. With `onOpen` its text opens elsewhere, and none under it.
 */
export function ReasoningBlock({
  item,
  open,
  onOpenChange,
  onOpen,
  trailing,
}: {
  item: ReasoningItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpen?: (() => void) | undefined;
  /** With `onOpen`: at the line's end. */
  trailing?: ReactNode;
}) {
  const { t } = useTranscriptText();
  const lead = <BrainIcon aria-hidden />;
  const label = reasoningText(item, t);
  if (onOpen || item.redacted || !reasoningSaysMore(item.content)) {
    return (
      <ActivityLine lead={lead}>
        <ActivityOpening onOpen={onOpen}>
          <ActivityLabel active={item.live && !item.redacted}>{label}</ActivityLabel>
        </ActivityOpening>
        {trailing}
      </ActivityLine>
    );
  }
  return (
    <FoldedLine
      lead={lead}
      label={label}
      active={item.live}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ReasoningText item={item} />
    </FoldedLine>
  );
}
