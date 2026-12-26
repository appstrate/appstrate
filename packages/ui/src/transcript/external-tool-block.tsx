// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { isTruncationMarker } from "@appstrate/core/bounded-content";
import type { QuestionOutcome } from "@appstrate/core/question";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { Badge, type BadgeProps } from "../components/badge.tsx";
import { Fact, FactGrid } from "../components/fact-grid.tsx";
import { ActivityLead } from "./activity-line.tsx";
import { AnswerLines } from "./answer-lines.tsx";
import { JsonView } from "./json-view.tsx";
import { showCall } from "./tool-presentation.ts";
import {
  externalToolResult,
  toolCallOutcome,
  type ClientResultItem,
  type ToolCallItem,
  type ToolCallState,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/** What a host knows of a block that its transcript does not say. */
export interface ExternalToolFacts {
  /** The call was handed over, and nobody has brought its result back yet. */
  awaited?: boolean;
  /** Under its values: who executes the tool, the run its other half is in. */
  note?: ReactNode;
}

const CALL_STATUS: Record<ToolCallState, { variant: BadgeProps["variant"]; label: string }> = {
  running: { variant: "running", label: "common:status.running" },
  handed_over: { variant: "pending", label: "transcript.externalTool.called" },
  // The platform answers such a call itself only to refuse it.
  success: { variant: "pending", label: "transcript.externalTool.called" },
  error: { variant: "failed", label: "transcript.tool.failed" },
  interrupted: { variant: "failed", label: "transcript.tool.interrupted" },
};
const AWAITED = { variant: "warning", label: "transcript.externalTool.awaited" } as const;
const RECEIVED = { variant: "success", label: "transcript.externalTool.received" } as const;

/** A list or an object as its JSON, any other value as it is. */
function Value({ value }: { value: unknown }) {
  return typeof value === "object" ? (
    <JsonView value={value} />
  ) : (
    <p className="break-words whitespace-pre-wrap">{String(value)}</p>
  );
}

/** A call's arguments, each under its own name. */
function Arguments({ value }: { value: unknown }) {
  // Served cut: the head of their JSON is all there is to show.
  if (isTruncationMarker(value) && value.reason === "size") return <Value value={value.preview} />;
  const named = asRecordOrNull(value);
  if (!named) return value === undefined ? null : <Value value={value} />;
  const entries = Object.entries(named);
  if (entries.length === 0) return null;
  return (
    <FactGrid columns={1}>
      {entries.map(([name, argument]) => (
        <Fact key={name} label={<code>{name}</code>}>
          <Value value={argument} />
        </Fact>
      ))}
    </FactGrid>
  );
}

/** The person's answers, numbered as the questions, which the run that asked holds. */
function Answered({ outcome }: { outcome: QuestionOutcome }) {
  const { t } = useTranscriptText();
  if ("skipped" in outcome) return <p>{t("question.skipped", { count: 1 })}</p>;
  if ("in_message" in outcome) return <p>{t("question.inMessage")}</p>;
  const { answers } = outcome;
  if (answers.length === 1) return <AnswerLines answer={answers[0]!} />;
  return (
    <ol className="flex list-decimal flex-col gap-2 pl-5">
      {answers.map((answer, index) => (
        <li key={index}>
          <AnswerLines answer={answer} />
        </li>
      ))}
    </ol>
  );
}

/**
 * A tool the platform does not execute, in the thread: the agent's call, which ends its run, or the
 * result that opens the next one; also the person's answer to a question, which opens it the same
 * way. A frame of its own, never a step of an activity, its values in
 * view: neither is something the agent did here.
 */
export function ExternalToolBlock({
  item,
  awaited = false,
  note,
}: ExternalToolFacts & { item: ToolCallItem | ClientResultItem }) {
  const { t } = useTranscriptText();
  const { Icon, label } = showCall({ toolName: item.name, args: undefined, client: true }, t);
  const isResult = item.kind === "client_result";
  const status = isResult ? RECEIVED : awaited ? AWAITED : CALL_STATUS[item.state];
  const error = isResult ? undefined : toolCallOutcome(item).error;
  const answered = isResult ? item.answer : undefined;
  const answer = answered && t("transcript.question.answer");
  return (
    <section
      aria-label={answer ?? `${t("common:externalTool")} ${label}`}
      className="my-2 flex min-w-0 flex-col gap-3 rounded-lg border p-3 text-sm"
    >
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <ActivityLead>
            <Icon aria-hidden />
          </ActivityLead>
          <span className="min-w-0 break-words">
            {answer ?? (
              <>
                {t("common:externalTool")} · <code className="text-foreground">{label}</code>
              </>
            )}
          </span>
        </div>
        {answer ? null : (
          <Badge variant={status.variant} className="ml-auto">
            {t(status.label)}
          </Badge>
        )}
      </div>
      <div className="max-h-80 overflow-y-auto empty:hidden">
        {answered ? (
          <Answered outcome={answered} />
        ) : isResult ? (
          <Value value={externalToolResult(item)} />
        ) : (
          <Arguments value={item.arguments} />
        )}
      </div>
      {error ? <p className="text-destructive text-xs break-words">{error}</p> : null}
      {note ? <p className="text-muted-foreground text-xs">{note}</p> : null}
    </section>
  );
}
