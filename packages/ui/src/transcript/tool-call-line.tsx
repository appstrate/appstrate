// SPDX-License-Identifier: Apache-2.0

import type * as React from "react";
import { WrenchIcon } from "lucide-react";
import { formatDuration } from "@appstrate/core/format";
import { ActivityLabel, ActivityLine, ActivityTrigger } from "./activity-line.tsx";
import { CallLine, CallName, CallStep } from "./call-step.tsx";
import { SubjectGlyph, type AgentGlyph } from "./subject-glyph.tsx";
import { presentationSubject, showCall } from "./tool-presentation.ts";
import { httpStatusOf, outcomePayloadOf } from "./tool-result.ts";
import { ToolCallDetail } from "./tool-response-detail.tsx";
import {
  preparingText,
  toolCallText,
  type ClientResultItem,
  type PreparingCallsItem,
  type ToolCallItem,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

export interface ToolCallLineProps {
  item: ToolCallItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The call opens elsewhere (the chat's context panel holds its detail): the line's name is a
   * button calling it, and the line is no disclosure.
   */
  onOpen?: (() => void) | undefined;
  /** Before the duration: what a host adds (a search's count, the space the call acted in). */
  trailing?: React.ReactNode;
  agentGlyph?: AgentGlyph | undefined;
}

/**
 * A tool call's line: what it acted on (its subject's glyph, else its tool's icon), its name and
 * target, its duration once answered, that it was handed to the application, a cross named with the
 * HTTP status when it failed or never answered; its detail (what it was given, what it answered)
 * opens under it.
 */
export function ToolCallLine({
  item,
  open,
  onOpenChange,
  onOpen,
  trailing,
  agentGlyph,
}: ToolCallLineProps) {
  const { t, locale } = useTranscriptText();
  const shown = toolCallText(item, t);
  const subject = presentationSubject(item.presentation);
  const duration = item.response?.duration_ms;
  const status =
    item.state === "error" && item.response
      ? httpStatusOf(
          item.response.is_error
            ? item.response.response
            : outcomePayloadOf(item.response.response),
        )
      : undefined;
  const failure =
    item.state === "error"
      ? {
          label:
            status === undefined
              ? t("transcript.tool.failed")
              : t("tool.failedHttp", { status: String(status) }),
        }
      : item.state === "interrupted"
        ? { label: t("transcript.tool.interrupted") }
        : undefined;
  const lead = subject ? (
    <SubjectGlyph subject={subject} agentGlyph={agentGlyph} />
  ) : (
    <shown.Icon aria-hidden />
  );
  const after = (
    <>
      {trailing}
      {duration === undefined ? null : (
        <span className="shrink-0 text-xs tabular-nums">{formatDuration(duration, locale)}</span>
      )}
      {item.state === "handed_over" ? (
        <span className="shrink-0 text-xs">{t("transcript.tool.handedOver")}</span>
      ) : null}
    </>
  );
  if (onOpen) {
    return (
      <CallLine
        lead={lead}
        control={
          <ActivityTrigger onClick={onOpen}>
            <CallName
              label={shown.label}
              idText={shown.idText}
              running={item.state === "running"}
            />
          </ActivityTrigger>
        }
        trailing={after}
        failure={failure}
      />
    );
  }
  return (
    <CallStep
      lead={lead}
      label={shown.label}
      idText={shown.idText}
      running={item.state === "running"}
      trailing={after}
      failure={failure}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ToolCallDetail item={item} />
    </CallStep>
  );
}

/** What the application answered to a call of the run before: named as that call was. */
export function ClientResultLine({
  item,
  open,
  onOpenChange,
}: {
  item: ClientResultItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranscriptText();
  const { Icon, label } = showCall({ toolName: item.name, args: undefined, client: true }, t);
  return (
    <CallStep
      lead={<Icon aria-hidden />}
      label={label}
      trailing={<span className="shrink-0 text-xs">{t("transcript.tool.clientResult")}</span>}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ToolCallDetail item={{ callId: item.callId, state: "success", response: item.response }} />
    </CallStep>
  );
}

/** The calls the model is writing, counted: none has started, so none is named. */
export function PreparingCallsLine({ item }: { item: PreparingCallsItem }) {
  const { t } = useTranscriptText();
  return (
    <ActivityLine lead={<WrenchIcon aria-hidden />}>
      <ActivityLabel active>{preparingText(item, t)}</ActivityLabel>
    </ActivityLine>
  );
}
