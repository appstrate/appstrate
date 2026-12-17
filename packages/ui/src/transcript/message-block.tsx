// SPDX-License-Identifier: Apache-2.0

import { BotIcon, FileIcon, PlugIcon, UserIcon } from "lucide-react";
import { cn } from "../cn.ts";
import type { MessageItem, UserPart } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

function PartView({ part }: { part: UserPart }) {
  switch (part.type) {
    case "text":
      return <p className="break-words whitespace-pre-wrap">{part.content}</p>;
    case "file":
      return (
        <span className="text-muted-foreground inline-flex max-w-full items-center gap-1.5 text-xs">
          <FileIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{part.name ?? part.uri}</span>
        </span>
      );
    case "agent_launch":
      return (
        <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
          <BotIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{part.title}</span>
        </span>
      );
    case "integration_resumed":
      return (
        <span className="text-muted-foreground inline-flex items-center gap-1.5 text-xs">
          <PlugIcon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{part.name ?? part.packageId}</span>
        </span>
      );
  }
}

/** A text a user or the model wrote: its text and files, under who wrote it. */
export function MessageBlock({ item, className }: { item: MessageItem; className?: string }) {
  const { t } = useTranscriptText();
  const Icon = item.role === "user" ? UserIcon : BotIcon;
  return (
    <div className={cn("flex min-w-0 gap-2 py-2 text-sm", className)}>
      <Icon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="sr-only">{t(`transcript.role.${item.role}`)}</span>
        {item.parts.map((part, index) => (
          <PartView key={index} part={part} />
        ))}
      </div>
    </div>
  );
}
