// SPDX-License-Identifier: Apache-2.0

import type * as React from "react";
import { WrenchIcon } from "lucide-react";
import { formatDuration } from "@appstrate/core/format";
import { ActivityChevron, ActivityLabel, ActivityLine, ActivityTrigger } from "./activity-line.tsx";
import { CallLine, CallName, CallStep } from "./call-step.tsx";
import { SubjectGlyph, type AgentGlyph } from "./subject-glyph.tsx";
import { presentationSubject } from "./tool-presentation.ts";
import { httpStatusOf, outcomePayloadOf } from "./tool-result.ts";
import { ToolCallDetail } from "./tool-response-detail.tsx";
import {
  preparingText,
  toolCallText,
  type PreparingCallsItem,
  type ToolCallItem,
} from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

export interface ToolCallLineProps {
  item: ToolCallItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The call opens elsewhere (its page's side panel holds its detail): the line's name is a button
   * calling it, and the line is no disclosure.
   */
  onOpen?: (() => void) | undefined;
  /** With `onOpen`: what it opens is on screen. */
  current?: boolean | undefined;
  /** With `onOpen`: the line fills its list, what follows the name one under the other at its end. */
  inList?: boolean | undefined;
  /** Before the duration: what a host adds (a search's count, the space the call acted in). */
  trailing?: React.ReactNode;
  agentGlyph?: AgentGlyph | undefined;
}

/**
 * A tool call's line: what it acted on (its subject's glyph, else its tool's icon), its name and
 * target, its duration once answered, that its tool is an external one, a cross named with the HTTP
 * status when it failed or never answered; its detail (what it was given, what it answered) opens
 * under it.
 */
export function ToolCallLine({
  item,
  open,
  onOpenChange,
  onOpen,
  current,
  inList = false,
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
      {item.client ? <span className="shrink-0 text-xs">{t("common:externalTool")}</span> : null}
    </>
  );
  if (onOpen) {
    return (
      <CallLine
        lead={lead}
        current={current}
        control={
          <ActivityTrigger
            className={inList ? "mr-auto" : undefined}
            aria-current={current || undefined}
            onClick={onOpen}
          >
            <CallName
              label={shown.label}
              idText={shown.idText}
              running={item.state === "running"}
            />
            {inList ? <ActivityChevron /> : null}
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

/** The calls the model is writing, counted: none has started, so none is named. */
export function PreparingCallsLine({ item }: { item: PreparingCallsItem }) {
  const { t } = useTranscriptText();
  return (
    <ActivityLine lead={<WrenchIcon aria-hidden />}>
      <ActivityLabel active>{preparingText(item, t)}</ActivityLabel>
    </ActivityLine>
  );
}
