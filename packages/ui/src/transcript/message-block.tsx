// SPDX-License-Identifier: Apache-2.0

import { useContext, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  BotIcon,
  CircleAlertIcon,
  FileIcon,
  PlugIcon,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../cn.ts";
import { GivenAnswer } from "./answer-lines.tsx";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";
import {
  messageText,
  stepText,
  type MessageItem,
  type StepItem,
  type UserPart,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** One part of a message the agent was given, beside its texts. */
export function PartView({ part }: { part: Exclude<UserPart, { type: "text" }> }) {
  switch (part.type) {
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
    case "agent_answer":
      return <GivenAnswer questions={part.questions} outcome={part.reply} />;
  }
}

/**
 * A text in the thread, after an icon on the column's edge. The icon is centred on the text's first
 * line, whatever its height: it follows an empty character on the same baseline.
 */
export function TextBlock({
  icon: Icon,
  iconClassName = "text-muted-foreground",
  className,
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "desktop-pointer:text-sm flex min-w-0 items-baseline gap-2 py-2 text-base",
        className,
      )}
    >
      <span aria-hidden className={cn("flex shrink-0 items-center select-none", iconClassName)}>
        {"\u200b"}
        <Icon className="size-4" />
      </span>
      {children}
    </div>
  );
}

/** What is said, under who speaks for a screen reader: the button that opens it, given `onOpen`. */
export function Said({
  label,
  onOpen,
  children,
}: {
  label: string;
  onOpen?: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      {onOpen ? (
        <button type="button" className="sr-only" onClick={onOpen}>
          {label}
        </button>
      ) : (
        <span className="sr-only">{label}</span>
      )}
      {children}
    </div>
  );
}

/**
 * A text the model wrote, under who wrote it: markdown, drawn by the host's renderer when it
 * provides one (`transcript-markdown.ts`).
 */
export function MessageText({
  item,
  onOpen,
}: {
  item: MessageItem;
  onOpen?: (() => void) | undefined;
}) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const text = item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");
  return (
    <Said label={messageText(item, t)} onOpen={onOpen}>
      {markdown ? markdown(text) : <p className="break-words whitespace-pre-wrap">{text}</p>}
    </Said>
  );
}

/** {@link MessageText} after the icon of who wrote it. */
export function MessageBlock({
  item,
  onOpen,
}: {
  item: MessageItem;
  onOpen?: (() => void) | undefined;
}) {
  return (
    <TextBlock icon={BotIcon}>
      <MessageText item={item} onOpen={onOpen} />
    </TextBlock>
  );
}

/** A warning's and an error's icon, in the colour a step of that level has. */
const LOG_LEVEL_ICONS: Record<string, { icon: LucideIcon; className: string }> = {
  warn: { icon: AlertTriangleIcon, className: "text-amber-600 dark:text-amber-500" },
  error: { icon: CircleAlertIcon, className: "text-destructive" },
};

/**
 * What the agent told its user through its `log` tool: read whole, as the model's text is
 * (markdown through the host's renderer), under the icon of its level.
 */
export function LogBlock({ item, onOpen }: { item: StepItem; onOpen?: (() => void) | undefined }) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const { label, detail = "" } = stepText(item.step, t);
  const level = LOG_LEVEL_ICONS[item.step.level];
  return (
    <TextBlock icon={level?.icon ?? BotIcon} iconClassName={level?.className}>
      <Said label={label} onOpen={onOpen}>
        {markdown ? markdown(detail) : <p className="break-words whitespace-pre-wrap">{detail}</p>}
      </Said>
    </TextBlock>
  );
}
