// SPDX-License-Identifier: Apache-2.0

import { useContext } from "react";
import { ScrollTextIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_CONTENT_CLASS,
  ACTIVITY_DETAIL_CLASS,
  ActivityChevron,
  ActivityLabel,
  ActivityLine,
  ActivityTrigger,
} from "./activity-line.tsx";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";
import type { MessageItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * A run's system instructions: one folded line at the top of its transcript, opening to their
 * text, markdown through the host's renderer when it provides one. The platform's launch message
 * joins them when it is all the run was told (`MessageItem.launchEntryId`).
 */
export function SystemInstructionsBlock({
  item,
  open,
  onOpenChange,
}: {
  item: MessageItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const text = item.parts.map((part) => (part.type === "text" ? part.content : "")).join("\n\n");
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <ActivityLine lead={<ScrollTextIcon aria-hidden />}>
        <CollapsibleTrigger render={<ActivityTrigger />}>
          <ActivityLabel>{t("transcript.system.label")}</ActivityLabel>
          <ActivityChevron />
        </CollapsibleTrigger>
      </ActivityLine>
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
        <div className={`${ACTIVITY_DETAIL_CLASS} text-muted-foreground text-sm`}>
          {markdown ? markdown(text) : <p className="break-words whitespace-pre-wrap">{text}</p>}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
