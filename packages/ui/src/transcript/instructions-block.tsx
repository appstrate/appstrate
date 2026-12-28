// SPDX-License-Identifier: Apache-2.0

import { ScrollTextIcon } from "lucide-react";
import { FoldedLine } from "./folded-line.tsx";
import { PartView } from "./message-block.tsx";
import type { MessageItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * What a run was given to read, its system instructions or a user-role message: one folded line
 * each, which is no part of the exchange a person reads.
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
  return (
    <FoldedLine
      lead={<ScrollTextIcon aria-hidden />}
      label={t(item.role === "system" ? "transcript.system.label" : "transcript.role.user")}
      open={open}
      onOpenChange={onOpenChange}
      className="text-muted-foreground flex flex-col gap-2 text-sm"
    >
      {item.parts.map((part, index) => (
        <PartView key={index} part={part} />
      ))}
    </FoldedLine>
  );
}
