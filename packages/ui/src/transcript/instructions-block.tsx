// SPDX-License-Identifier: Apache-2.0

import { ScrollTextIcon } from "lucide-react";
import { FoldedLine } from "./folded-line.tsx";
import { JsonView } from "./json-view.tsx";
import { PartView } from "./message-block.tsx";
import type { MessageItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * What a run was given to read, its system instructions or a user-role message: one folded line
 * each, which is no part of the exchange a person reads. Its texts are one, as the runner sends them
 * to the model, and verbatim, as a tool's input is.
 */
export function InstructionsBlock({
  item,
  open,
  onOpenChange,
}: {
  item: MessageItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranscriptText();
  const received = item.toAssistant ? "transcript.role.toAssistant" : "transcript.role.user";
  const texts = item.parts.flatMap((part) => (part.type === "text" ? [part.content] : []));
  return (
    <FoldedLine
      lead={<ScrollTextIcon aria-hidden />}
      label={t(item.role === "system" ? "transcript.system.label" : received)}
      open={open}
      onOpenChange={onOpenChange}
      className="flex flex-col gap-2 text-sm"
    >
      {texts.length > 0 && <JsonView value={texts.join("\n\n")} className="max-h-80" />}
      {item.parts.map(
        (part, index) => part.type !== "text" && <PartView key={index} part={part} />,
      )}
    </FoldedLine>
  );
}
