// SPDX-License-Identifier: Apache-2.0

import { formatDuration } from "@appstrate/core/format";
import { CallStep } from "./call-step.tsx";
import { SubjectGlyph, type AgentGlyph } from "./subject-glyph.tsx";
import { presentationSubject } from "./tool-presentation.ts";
import { ToolResponseDetail } from "./tool-response-detail.tsx";
import { toolCallOutcome, toolCallText, type ToolCallItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

/**
 * A tool call's line: what it acted on (its subject's glyph, else its tool's icon), its name and
 * target, its duration once answered, a cross when it failed or never answered; its detail (what it
 * was given, what it answered) opens under it.
 */
export function ToolCallLine({
  item,
  open,
  onOpenChange,
  agentGlyph,
}: {
  item: ToolCallItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentGlyph?: AgentGlyph | undefined;
}) {
  const { t, locale } = useTranscriptText();
  const shown = toolCallText(item, t);
  const subject = presentationSubject(item.presentation);
  const duration = item.response?.duration_ms;
  const { output, error } = toolCallOutcome(item);
  const failure =
    item.state === "error"
      ? { label: t("transcript.tool.failed") }
      : item.state === "interrupted"
        ? { label: t("transcript.tool.interrupted") }
        : undefined;
  return (
    <CallStep
      lead={
        subject ? (
          <SubjectGlyph subject={subject} agentGlyph={agentGlyph} />
        ) : (
          <shown.Icon aria-hidden />
        )
      }
      label={shown.label}
      idText={shown.idText}
      running={item.state === "running"}
      trailing={
        duration === undefined ? null : (
          <span className="shrink-0 text-xs tabular-nums">{formatDuration(duration, locale)}</span>
        )
      }
      failure={failure}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ToolResponseDetail
        input={item.arguments}
        output={output}
        error={
          error ?? (item.state === "interrupted" ? t("transcript.tool.interrupted") : undefined)
        }
        metadata={{
          tool_call_id: item.callId,
          ...(duration === undefined ? {} : { duration_ms: duration }),
        }}
      />
    </CallStep>
  );
}
