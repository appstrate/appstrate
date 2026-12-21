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
 * says so; one in progress shimmers. `titled`: the line above already reads as its label (an
 * activity without a call), so it is its text alone.
 */
export function ReasoningBlock({
  item,
  open,
  onOpenChange,
  titled = false,
}: {
  item: ReasoningItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  titled?: boolean;
}) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const lead = <BrainIcon aria-hidden />;
  const text = (className: string) => (
    <div className={`${className} text-muted-foreground text-sm break-words`}>
      {markdown ? markdown(item.content) : <p className="whitespace-pre-wrap">{item.content}</p>}
    </div>
  );
  if (item.redacted) {
    return (
      <ActivityLine lead={lead}>
        <ActivityLabel>{t("transcript.reasoning.redacted")}</ActivityLabel>
      </ActivityLine>
    );
  }
  if (titled) return reasoningTitle(item.content) ? text("pb-2") : null;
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
        {text(ACTIVITY_DETAIL_CLASS)}
      </CollapsibleContent>
    </Collapsible>
  );
}
