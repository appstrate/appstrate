// SPDX-License-Identifier: Apache-2.0

import { useContext, type ReactNode } from "react";
import { BrainIcon } from "lucide-react";
import { cn } from "../cn.ts";
import { ActivityLabel, ActivityLine, ActivityOpening } from "./activity-line.tsx";
import { FoldedLine } from "./folded-line.tsx";
import { reasoningSaysMore } from "./reasoning-title.ts";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";
import { reasoningText, type ReasoningItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** A reasoning's text, through the host's markdown; a withheld one says so. */
export function ReasoningText({ item, className }: { item: ReasoningItem; className?: string }) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  let text: ReactNode;
  if (item.redacted) text = t("transcript.reasoning.redacted");
  else if (markdown) text = markdown(item.content);
  else text = <p className="whitespace-pre-wrap">{item.content}</p>;
  return <div className={cn("text-muted-foreground text-sm break-words", className)}>{text}</div>;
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
