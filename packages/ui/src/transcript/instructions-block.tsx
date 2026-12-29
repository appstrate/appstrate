// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { ScrollTextIcon } from "lucide-react";
import { ActivityLabel, ActivityLine, ActivityOpening } from "./activity-line.tsx";
import { JsonView } from "./json-view.tsx";
import { PartView } from "./message-block.tsx";
import { messageText, type MessageItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * What a run was given to read, its system instructions or a user-role message: one line each, which
 * is no part of the exchange a person reads. {@link InstructionsText} is what it opens.
 */
export function InstructionsLine({
  item,
  onOpen,
  trailing,
}: {
  item: MessageItem;
  onOpen: (() => void) | undefined;
  trailing?: ReactNode;
}) {
  const { t } = useTranscriptText();
  return (
    <ActivityLine lead={<ScrollTextIcon aria-hidden />}>
      <ActivityOpening onOpen={onOpen}>
        <ActivityLabel>{messageText(item, t)}</ActivityLabel>
      </ActivityOpening>
      {trailing}
    </ActivityLine>
  );
}

/** Its texts are one, as the runner sends them to the model, and verbatim, as a tool's input is. */
export function InstructionsText({ item }: { item: MessageItem }) {
  const texts = item.parts.flatMap((part) => (part.type === "text" ? [part.content] : []));
  return (
    <div className="flex flex-col gap-2 text-sm">
      {texts.length > 0 && <JsonView value={texts.join("\n\n")} />}
      {item.parts.map(
        (part, index) => part.type !== "text" && <PartView key={index} part={part} />,
      )}
    </div>
  );
}
