// SPDX-License-Identifier: Apache-2.0

import { useContext, type ReactNode } from "react";
import {
  AlertTriangleIcon,
  BotIcon,
  CircleAlertIcon,
  FileIcon,
  MessageCircleQuestionIcon,
  PlugIcon,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../cn.ts";
import { GivenAnswer } from "./answer-lines.tsx";
import { TranscriptMarkdownContext } from "./transcript-markdown.ts";
import { stepText, type MessageItem, type StepItem, type UserPart } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** A reply given on an agent's card, under what the agent asked. */
function AgentAnswer({ part }: { part: Extract<UserPart, { type: "agent_answer" }> }) {
  const { t } = useTranscriptText();
  const title = t("transcript.question.answerTo", { agent: part.agent });
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-3 rounded-lg border p-3">
      <p className="text-muted-foreground flex items-start gap-2">
        <MessageCircleQuestionIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 break-words">{title}</span>
      </p>
      <GivenAnswer questions={part.questions} outcome={part.reply} />
    </section>
  );
}

/** One part of a message the agent was given, its text drawn as the model's is. */
export function PartView({ part }: { part: UserPart }) {
  const markdown = useContext(TranscriptMarkdownContext);
  switch (part.type) {
    case "text":
      return markdown ? (
        markdown(part.content)
      ) : (
        <p className="break-words whitespace-pre-wrap">{part.content}</p>
      );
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
      return <AgentAnswer part={part} />;
  }
}

/** A text in the thread, after an icon on the column's edge. */
function TextBlock({
  icon: Icon,
  iconClassName = "text-muted-foreground",
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 gap-2 py-2 text-sm">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", iconClassName)} />
      {children}
    </div>
  );
}

/** What is said, under who speaks for a screen reader. */
function Said({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

/**
 * A text the model wrote, under who wrote it: markdown, drawn by the host's renderer when it
 * provides one (`transcript-markdown.ts`).
 */
export function MessageText({ item }: { item: MessageItem }) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const text = item.parts.map((part) => (part.type === "text" ? part.content : "")).join("");
  return (
    <Said label={t("transcript.role.assistant")}>
      {markdown ? markdown(text) : <p className="break-words whitespace-pre-wrap">{text}</p>}
    </Said>
  );
}

/** {@link MessageText} after the icon of who wrote it. */
export function MessageBlock({ item }: { item: MessageItem }) {
  return (
    <TextBlock icon={BotIcon}>
      <MessageText item={item} />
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
export function LogBlock({ item }: { item: StepItem }) {
  const { t } = useTranscriptText();
  const markdown = useContext(TranscriptMarkdownContext);
  const { label, detail = "" } = stepText(item.step, t);
  const level = LOG_LEVEL_ICONS[item.step.level];
  return (
    <TextBlock icon={level?.icon ?? BotIcon} iconClassName={level?.className}>
      <Said label={label}>
        {markdown ? markdown(detail) : <p className="break-words whitespace-pre-wrap">{detail}</p>}
      </Said>
    </TextBlock>
  );
}
