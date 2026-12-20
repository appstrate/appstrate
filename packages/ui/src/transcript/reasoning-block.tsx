// SPDX-License-Identifier: Apache-2.0

import { useContext } from "react";
import { BrainIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../components/collapsible.tsx";
import {
  ACTIVITY_CONTENT_CLASS,
  ACTIVITY_DETAIL_CLASS,
  ActivityChevron,
  ActivityLabel,
  ActivityLine,
  ActivityTrigger,
} from "./activity-line.tsx";
import { reasoningSaysMore, reasoningTitle } from "./reasoning-title.ts";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";
import type { ReasoningItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * A reasoning: its first line as its label, the rest under it when it says more. A withheld one
 * says so; one in progress shimmers.
 */
export function ReasoningBlock({
  item,
  open,
  onOpenChange,
}: {
  item: ReasoningItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const lead = <BrainIcon aria-hidden />;
  if (item.redacted) {
    return (
      <ActivityLine lead={lead}>
        <ActivityLabel>{t("transcript.reasoning.redacted")}</ActivityLabel>
      </ActivityLine>
    );
  }
  const label =
    reasoningTitle(item.content) || t(item.live ? "reasoning.running" : "reasoning.done");
  if (!reasoningSaysMore(item.content)) {
    return (
      <ActivityLine lead={lead}>
        <ActivityLabel active={item.live}>{label}</ActivityLabel>
      </ActivityLine>
    );
  }
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <ActivityLine lead={lead}>
        <CollapsibleTrigger render={<ActivityTrigger />}>
          <ActivityLabel active={item.live}>{label}</ActivityLabel>
          <ActivityChevron />
        </CollapsibleTrigger>
      </ActivityLine>
      <CollapsibleContent className={ACTIVITY_CONTENT_CLASS}>
        <div className={`${ACTIVITY_DETAIL_CLASS} text-muted-foreground text-sm break-words`}>
          {markdown ? (
            markdown(item.content)
          ) : (
            <p className="whitespace-pre-wrap">{item.content}</p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
