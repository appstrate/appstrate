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

/** A call's detail: under its line, and in the app's detail panels. */
export function ToolCallDetail({
  item,
}: {
  item: Pick<ToolCallItem, "callId" | "state" | "response"> & { arguments?: unknown };
}) {
  const { t } = useTranscriptText();
  const outcome = toolCallOutcome(item);
  const error =
    outcome.error ?? (item.state === "interrupted" ? t("transcript.tool.interrupted") : undefined);
  const duration = item.response?.duration_ms;
  return (
    <div className="flex flex-col gap-4">
      <JsonSection title={t("tool.detail.input")} value={item.arguments} />
      <JsonSection title={t("tool.detail.output")} value={outcome.output} />
      {item.state === "handed_over" ? (
        <DetailSection title={t("tool.detail.output")}>
          <p className="text-xs">{t("transcript.tool.handedOver")}</p>
        </DetailSection>
      ) : null}
      {error ? (
        <DetailSection title={t("tool.detail.error")}>
          <p className="text-destructive text-xs break-words whitespace-pre-wrap">{error}</p>
        </DetailSection>
      ) : null}
      <JsonSection
        title={t("tool.detail.metadata")}
        value={{
          tool_call_id: item.callId,
          ...(duration === undefined ? {} : { duration_ms: duration }),
        }}
      />
    </div>
  );
}
