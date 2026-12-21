// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, type ReactNode } from "react";
import { ExternalLinkIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runFailureMessage } from "@appstrate/module-chat/run-events";
import { transcriptBlocks, transcriptItems } from "@appstrate/ui/transcript/rows";
import { TranscriptView } from "@appstrate/ui/transcript/transcript-view";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { RunStatus } from "@appstrate/core/run-status";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ErrorState } from "../../components/page-states";
import { JournalRowsSkeleton, TextSkeleton } from "../../components/loading-skeletons";
import { RunCostReadout } from "../../components/run-cost-readout";
import { StructuredOutputBody } from "../../components/run-detail/run-results-view";
import { RunTranscriptScope } from "../../components/run-detail/run-execution-view";
import type { components } from "../../api/client";
import { useFiles } from "../../hooks/use-files";
import { useCancelRun } from "../../hooks/use-mutations";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { TranscriptReadError } from "../../components/transcript-read-error";
import { useRunTranscriptIn } from "../../hooks/use-run-transcript";
import { producedRunFiles } from "../../lib/files";
import { readShown } from "./use-conversation-lists";
import { ConversationFileRow } from "./conversation-file-row";
import { ShowInThreadAction } from "./show-in-thread-action";
import type { StoredSidebarFile } from "./conversation-sidebar-state";

/** The height the run's transcript scrolls in, under its detail's other sections. */
const TRANSCRIPT_HEIGHT = 288;

/** The box the run's transcript is drawn in, and its rows on their way. */
const TRANSCRIPT_BOX_CLASS = "bg-muted/40 rounded-md py-1";

/** A section of an open run's detail: a small heading (under the tab's) over its content. */
function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** The run's produced files, read across spaces while its line is open. */
function RunFiles({
  run,
  named,
  onSelectFile,
}: {
  run: EnrichedRun;
  named: boolean;
  onSelectFile: (file: StoredSidebarFile) => void;
}) {
  const { t } = useTranslation("chat");
  const query = useFiles({ spanning: true, runId: run.id, limit: 100 });
  const read = readShown(query);
  if (read === "error") return <ErrorState error={query.error} compact />;
  // A read the reader may not make never starts: nothing waits for it.
  if (read === "pending") {
    return query.isFetching && run.file_counts.output > 0 ? <TextSkeleton lines={1} /> : null;
  }
  // A file chained in from an earlier run sits in the run's container too: only its own outputs.
  const files = producedRunFiles(query.data?.data ?? [], run.id);
  if (files.length === 0) return null;
  return (
    <DetailSection title={t("context.runs.files")}>
      <div className="-mx-4 divide-y">
        {files.map((file) => (
          <ConversationFileRow key={file.id} file={file} named={named} onSelect={onSelectFile} />
        ))}
      </div>
    </DetailSection>
  );
}

/**
 * The run's transcript, live while it runs, drawn as its page's Journal draws it: its steps,
 * activities and the runs it launched, by the same rule; it follows its tail while the reader is
 * at its bottom.
 */
function RunTranscript({ run, running }: { run: EnrichedRun; running: boolean }) {
  const { t } = useTranslation("chat");
  const transcript = useRunTranscriptIn(run.id, run.spaceId);
  const items = useMemo(
    () => transcriptItems(transcript.entries, transcript.live, { running }),
    [transcript.entries, transcript.live, running],
  );
  const blocks = useMemo(() => transcriptBlocks(items, { fold: true }), [items]);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [followTail, setFollowTail] = useState(running);
  const failed = transcript.status === "error";
  if (failed && items.length === 0) {
    return (
      <TranscriptReadError
        error={transcript.error}
        onRetry={transcript.retry}
        retrying={transcript.retrying}
        partial={false}
        compact
      />
    );
  }
  if (items.length === 0) {
    return transcript.status === "loading" ? (
      <DetailSection title={t("context.runs.log")}>
        <JournalRowsSkeleton rows={3} className={TRANSCRIPT_BOX_CLASS} />
      </DetailSection>
    ) : null;
  }
  return (
    <DetailSection title={t("context.runs.log")}>
      {failed ? (
        <TranscriptReadError
          error={transcript.error}
          onRetry={transcript.retry}
          retrying={transcript.retrying}
          partial
        />
      ) : null}
      <RunTranscriptScope run={run} entries={transcript.entries}>
        <TranscriptView
          blocks={blocks}
          open={open}
          onOpenChange={(id, next) => setOpen((prev) => ({ ...prev, [id]: next }))}
          running={running}
          followTail={followTail}
          onFollowTailChange={setFollowTail}
          aria-label={t("context.runs.log")}
          className={TRANSCRIPT_BOX_CLASS}
          style={{ maxHeight: TRANSCRIPT_HEIGHT }}
          initialHeight={TRANSCRIPT_HEIGHT}
        />
      </RunTranscriptScope>
    </DetailSection>
  );
}

/**
 * An open run's detail, each section only when it has something to say: its actions, its error,
 * its result, its files, its transcript (live while it runs), then its model and cost.
 */
export function RunDetail({
  run,
  status,
  error,
  named,
  cancellable,
  missing,
  onShowInThread,
  onSelectFile,
}: {
  run: EnrichedRun;
  status: RunStatus;
  error: string | undefined;
  named: boolean;
  cancellable: boolean;
  missing: boolean;
  onShowInThread: () => void;
  onSelectFile: (file: StoredSidebarFile) => void;
}) {
  const { t } = useTranslation("chat");
  const href = useRunPageHref(run);
  const cancel = useCancelRun();
  const failure = runFailureMessage(status, error);
  // `output` is agent-declared, so the spec leaves it `unknown`: narrowed as the run page does.
  const result = run.result as components["schemas"]["Run"]["result"];
  const output = result?.output as Record<string, unknown> | undefined;
  const meta = run.model_label || run.cost != null;

  return (
    <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
      <ShowInThreadAction
        missing={missing}
        missedLabel={t("context.runs.notInThread")}
        onShowInThread={onShowInThread}
      >
        {href ? (
          <Button
            variant="outline"
            size="sm"
            className="desktop-pointer:h-9 h-10"
            render={<Link to={href} state={{ runNumber: run.runNumber }} />}
          >
            <ExternalLinkIcon />
            {t("context.runs.openPage")}
          </Button>
        ) : null}
        {cancellable ? (
          <PendingButton
            variant="outline"
            size="sm"
            className="desktop-pointer:h-9 h-10"
            pending={cancel.isPending}
            onClick={() => cancel.mutate({ id: run.id, spaceId: run.spaceId })}
          >
            {t("context.runs.cancel")}
          </PendingButton>
        ) : null}
      </ShowInThreadAction>
      {failure ? (
        <DetailSection title={t("context.runs.error")}>
          <p className="text-sm break-words">{failure}</p>
        </DetailSection>
      ) : null}
      {output && Object.keys(output).length > 0 ? (
        <DetailSection title={t("context.runs.result")}>
          <StructuredOutputBody output={output} schema={undefined} />
        </DetailSection>
      ) : null}
      <RunFiles run={run} named={named} onSelectFile={onSelectFile} />
      <RunTranscript run={run} running={!isTerminalRunStatus(status)} />
      {meta ? (
        <p className="text-muted-foreground flex flex-wrap gap-x-1.5 text-xs">
          {run.model_label ? <span>{run.model_label}</span> : null}
          {run.model_label && run.model_connection_label ? (
            <>
              <span aria-hidden>·</span>
              <span>{run.model_connection_label}</span>
            </>
          ) : null}
          {run.model_label && run.cost != null ? <span aria-hidden>·</span> : null}
          {run.cost != null ? (
            <RunCostReadout cost={run.cost} pricingStatus={run.cost_pricing_status} />
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
