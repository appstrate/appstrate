// SPDX-License-Identifier: Apache-2.0

/**
 * A tool call's detail: what it was given, what it answered, its failure, its metadata; an empty
 * section is left out. Drawn under a call's line, in the chat's context panel and in the Journal.
 */

import type * as React from "react";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import { JsonView } from "./json-view.tsx";
import { toolCallOutcome, type ToolCallItem } from "./transcript-rows.ts";
import { useTranscriptText } from "./transcript-text.ts";

function hasContent(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const rec = asRecordOrNull(value);
  if (rec) return Object.keys(rec).length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h4 className="text-muted-foreground text-xs font-medium">{title}</h4>
      {children}
    </section>
  );
}

function JsonSection({ title, value }: { title: string; value: unknown }) {
  if (!hasContent(value)) return null;
  return (
    <DetailSection title={title}>
      <JsonView value={value} />
    </DetailSection>
  );
}

export function ToolResponseDetail({
  input,
  output,
  error,
  metadata,
}: {
  input: unknown;
  /** Unwrapped (`unwrapMcpResult`). */
  output: unknown;
  error?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}) {
  const { t } = useTranscriptText();
  return (
    <div className="flex flex-col gap-4">
      <JsonSection title={t("tool.detail.input")} value={input} />
      <JsonSection title={t("tool.detail.output")} value={output} />
      {error ? (
        <DetailSection title={t("tool.detail.error")}>
          <p className="text-destructive text-xs break-words whitespace-pre-wrap">{error}</p>
        </DetailSection>
      ) : null}
      <JsonSection title={t("tool.detail.metadata")} value={metadata} />
    </div>
  );
}

/** {@link ToolResponseDetail} of a transcript's call: under its line, and in the app's detail panel. */
export function ToolCallDetail({ item }: { item: ToolCallItem }) {
  const { t } = useTranscriptText();
  const { output, error } = toolCallOutcome(item);
  const duration = item.response?.duration_ms;
  return (
    <ToolResponseDetail
      input={item.arguments}
      output={output}
      error={error ?? (item.state === "interrupted" ? t("transcript.tool.interrupted") : undefined)}
      metadata={{
        tool_call_id: item.callId,
        ...(duration === undefined ? {} : { duration_ms: duration }),
      }}
    />
  );
}
