// SPDX-License-Identifier: Apache-2.0

/**
 * What a run did, once open, as `useRunWork` read it: drawn in the flow of what holds it, or what
 * stands for it while it cannot be.
 */

import * as React from "react";
import { ActivityLabel, ActivityLine } from "./activity-line.tsx";
import { NestedRunHostContext, OpenRunsContext } from "./nested-run-host.ts";
import type { BlockRendering } from "./transcript-blocks.tsx";
import { useTranscriptText } from "./transcript-text.ts";
import { TranscriptBlocks } from "./transcript-view.tsx";
import type { useRunWork } from "./use-run-work.ts";

/** Marks `runId` open around `children`: a page showing a run's transcript wraps it in this. */
export function OpenRunScope({ runId, children }: { runId: string; children: React.ReactNode }) {
  const open = React.useContext(OpenRunsContext);
  const value = React.useMemo(() => [...open, runId], [open, runId]);
  return <OpenRunsContext value={value}>{children}</OpenRunsContext>;
}

function RetryReadButton({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranscriptText();
  return (
    <button type="button" className="shrink-0 text-xs underline" onClick={onRetry}>
      {t("transcript.retry")}
    </button>
  );
}

export function RunWork({
  work,
  loading,
  agentGlyph,
  externalTool,
  slots,
  focusEntryId,
  itemActions,
  around,
  failure,
}: {
  work: ReturnType<typeof useRunWork>;
  /** Stands for the lines until the first ones are read. Default: a line saying so. */
  loading?: React.ReactNode;
  /** Says that they could not be read, or not all when some are `held`. Default: a line, and a retry. */
  failure?: ((held: boolean) => React.ReactNode) | undefined;
  /** Around the lines (what the host knows of the runs inside the run). */
  around?: ((content: React.ReactNode) => React.ReactNode) | undefined;
} & Pick<
  BlockRendering,
  "agentGlyph" | "externalTool" | "slots" | "focusEntryId" | "itemActions"
>) {
  const { t } = useTranscriptText();
  const host = React.useContext(NestedRunHostContext);
  const { runId, spaceId, reading, blocks, setOpen } = work;
  // A run launched inside this one is read in this run's space by default.
  const innerHost = React.useMemo(() => (host ? { ...host, spaceId } : null), [host, spaceId]);

  // A part of the run's lines held is no reading of it: the failure is said under them, with a retry.
  const failed = reading.status === "error";
  const held = blocks.length > 0;
  if (!work.alreadyOpen && reading.status === "loading" && !held && loading !== undefined) {
    return loading;
  }
  if (!work.alreadyOpen && failed && !held && failure) return failure(false);
  // What is said in place of the run's lines.
  const note = work.alreadyOpen
    ? t("transcript.run.alreadyOpen")
    : reading.status === "missing"
      ? t("run.noAccess")
      : held
        ? null
        : failed
          ? t("transcript.run.unreadable")
          : reading.status === "loading"
            ? t("transcript.run.loading")
            : t(work.ended ? "transcript.run.none" : "transcript.run.empty");
  if (note !== null || runId === null) {
    return (
      <ActivityLine lead={null} className={failed ? "text-destructive" : undefined}>
        <ActivityLabel>{note}</ActivityLabel>
        {failed ? <RetryReadButton onRetry={reading.retry} /> : null}
      </ActivityLine>
    );
  }
  const content = (
    <>
      <TranscriptBlocks
        blocks={blocks}
        open={work.open}
        onOpenChange={(id, next) => setOpen((prev) => ({ ...prev, [id]: next }))}
        running={work.inFlight}
        agentGlyph={agentGlyph}
        externalTool={externalTool}
        slots={slots}
        focusEntryId={focusEntryId}
        itemActions={itemActions}
      />
      {failed && failure ? (
        failure(true)
      ) : failed ? (
        <ActivityLine lead={null} className="text-destructive">
          <ActivityLabel>{t("transcript.run.partial")}</ActivityLabel>
          <RetryReadButton onRetry={reading.retry} />
        </ActivityLine>
      ) : null}
    </>
  );
  return (
    <OpenRunScope runId={runId}>
      <NestedRunHostContext value={innerHost}>
        {around ? around(content) : content}
      </NestedRunHostContext>
    </OpenRunScope>
  );
}
