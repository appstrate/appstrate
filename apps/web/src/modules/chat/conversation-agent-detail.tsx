// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, type ReactNode } from "react";
import { ArrowLeftIcon, ExternalLinkIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun } from "@appstrate/shared-types";
import { runFailureMessage } from "@appstrate/module-chat/run-events";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { Button } from "@appstrate/ui/components/button";
import { PendingButton } from "@/components/app-ui/pending-button";
import { ErrorState } from "../../components/page-states";
import { TextSkeleton, Waiting } from "../../components/loading-skeletons";
import { RunCostReadout } from "../../components/run-cost-readout";
import { StructuredOutputBody } from "../../components/run-detail/run-results-view";
import type { components } from "../../api/client";
import { useFiles } from "../../hooks/use-files";
import { useCancelRun } from "../../hooks/use-mutations";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import type { TreeRun } from "../../hooks/use-run-tree";
import { useRun } from "../../hooks/use-runs";
import { TranscriptReadError } from "../../components/transcript-read-error";
import { useRunTranscriptIn, useTranscriptWords } from "../../hooks/use-run-transcript";
import { producedRunFiles } from "../../lib/files";
import { formatDateField } from "../../lib/format-date";
import { readShown } from "./use-conversation-lists";
import { ConversationFileRow } from "./conversation-file-row";
import { CallLineSkeleton } from "./conversation-tools-tab";
import { ShowInThreadAction } from "./show-in-thread-action";
import type { StoredSidebarFile } from "./conversation-sidebar-state";

/** A section of an open agent's detail: a small heading (under the tab's) over its content. */
function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-muted-foreground text-xs font-medium">{title}</h3>
      {children}
    </section>
  );
}

/** The files the agent produced, read across spaces while its detail is open. */
function AgentFiles({
  runId,
  expected,
  active,
  named,
  onSelectFile,
}: {
  runId: string;
  /** Its run counts some: they are waited for in their place. */
  expected: boolean;
  active: boolean;
  named: boolean;
  onSelectFile: (file: StoredSidebarFile) => void;
}) {
  const { t } = useTranslation("chat");
  const query = useFiles({ spanning: true, runId, limit: 100, enabled: active });
  const read = readShown(query);
  if (read === "error") return <ErrorState error={query.error} compact />;
  // A read the reader may not make never starts: nothing waits for it.
  if (read === "pending") {
    return query.isFetching && expected ? <TextSkeleton lines={1} /> : null;
  }
  // A file chained in from an earlier run sits in the run's container too: only its own outputs.
  const files = producedRunFiles(query.data?.data ?? [], runId);
  if (files.length === 0) return null;
  return (
    <DetailSection title={t("context.agents.files")}>
      <div className="-mx-4 divide-y">
        {files.map((file) => (
          <ConversationFileRow key={file.id} file={file} named={named} onSelect={onSelectFile} />
        ))}
      </div>
    </DetailSection>
  );
}

/** The agent's tool calls, off its transcript, live while it runs: each the Journal's own line. */
function AgentToolCalls({ run, active }: { run: TreeRun; active: boolean }) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const running = !isTerminalRunStatus(run.status);
  const transcript = useRunTranscriptIn(active ? run.id : null, run.spaceId);
  const calls = useMemo(
    () =>
      transcriptItems(transcript.entries, transcript.live, { running }).filter(
        (item): item is ToolCallItem => item.kind === "tool",
      ),
    [transcript.entries, transcript.live, running],
  );
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const failed = transcript.status === "error";
  const reading = transcript.status === "loading";
  if (calls.length === 0 && !failed && !reading) {
    // « No call » is said when both know it: a count of `null` was not recorded.
    const none = transcript.status === "ready" && run.tool_call_count === 0;
    return none ? (
      <DetailSection title={t("context.agents.calls")}>
        <p className="text-muted-foreground text-xs">{t("context.agents.noCall")}</p>
      </DetailSection>
    ) : null;
  }
  return (
    <DetailSection title={t("context.agents.calls")}>
      {failed ? (
        <TranscriptReadError
          error={transcript.error}
          onRetry={transcript.retry}
          retrying={transcript.retrying}
          partial={calls.length > 0}
          compact
        />
      ) : null}
      {calls.length > 0 ? (
        <TranscriptTextContext value={words}>
          <div>
            {calls.map((item) => (
              <ToolCallLine
                key={item.id}
                item={item}
                open={open[item.id] ?? false}
                onOpenChange={(next) => setOpen((prev) => ({ ...prev, [item.id]: next }))}
              />
            ))}
          </div>
        </TranscriptTextContext>
      ) : reading ? (
        <Waiting>
          {["w-32", "w-40", "w-28"].map((width) => (
            <CallLineSkeleton key={width} width={width} />
          ))}
        </Waiting>
      ) : null}
    </DetailSection>
  );
}

/**
 * An open agent's detail, each section only when it has something to say: the way back and its
 * actions, its error, its result, its files, its tool calls, then its model, its launch and what it
 * cost alone. Its sub-agents follow it as the lines under its own.
 */
export function AgentDetail({
  run,
  held,
  active,
  named,
  back,
  thread,
  onSelectFile,
}: {
  run: TreeRun;
  /** Its whole row, held by the conversation's list; a sub-agent's is read here. */
  held: EnrichedRun | undefined;
  active: boolean;
  /** The list spans several spaces: a file names its own. */
  named: boolean;
  back: { label: string; onClick: () => void } | undefined;
  /** Its line in the thread: the agents the conversation launched itself have one. */
  thread: { missing: boolean; onShow: () => void } | undefined;
  onSelectFile: (file: StoredSidebarFile) => void;
}) {
  const { t } = useTranslation("chat");
  const canIn = useRowSpaceGrants();
  const href = useRunPageHref(run);
  const cancel = useCancelRun();
  const read = useRun(active && !held ? run.id : undefined, run.spaceId);
  const whole = held ?? read.data;
  const failure = runFailureMessage(run.status, whole?.error ?? undefined);
  // `output` is agent-declared, so the spec leaves it `unknown`: narrowed as the run page does.
  const result = whole?.result as components["schemas"]["Run"]["result"] | undefined;
  const output = result?.output as Record<string, unknown> | undefined;
  // A remote run's process runs on its caller's host: the platform cannot signal it.
  const cancellable =
    !isTerminalRunStatus(run.status) &&
    run.runOrigin !== "remote" &&
    canIn(run.spaceId, "runs:cancel");
  const facts = [
    whole?.model_label,
    whole?.model_label && whole.model_connection_label,
    run.started_at && formatDateField(run.started_at),
  ].filter(Boolean);

  const actions = (
    <>
      {href ? (
        <Button
          variant="outline"
          size="sm"
          className="desktop-pointer:h-9 h-10"
          render={<Link to={href} state={{ runNumber: run.runNumber }} />}
        >
          <ExternalLinkIcon />
          {t("context.agents.openPage")}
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
          {t("context.agents.cancel")}
        </PendingButton>
      ) : null}
    </>
  );

  return (
    <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
      <div className="flex flex-col gap-2">
        {back ? (
          <Button
            variant="ghost"
            size="sm"
            className="desktop-pointer:h-8 -ml-2 h-10 max-w-full self-start px-2"
            onClick={back.onClick}
          >
            <ArrowLeftIcon />
            <span className="truncate">{back.label}</span>
          </Button>
        ) : null}
        {thread ? (
          <ShowInThreadAction
            missing={thread.missing}
            missedLabel={t("context.agents.notInThread")}
            onShowInThread={thread.onShow}
          >
            {actions}
          </ShowInThreadAction>
        ) : (
          <div className="flex flex-wrap gap-2">{actions}</div>
        )}
      </div>
      {!whole && read.error ? <ErrorState error={read.error} compact /> : null}
      {failure ? (
        <DetailSection title={t("context.agents.error")}>
          <p className="text-sm break-words">{failure}</p>
        </DetailSection>
      ) : null}
      {output && Object.keys(output).length > 0 ? (
        <DetailSection title={t("context.agents.result")}>
          <StructuredOutputBody output={output} schema={undefined} />
        </DetailSection>
      ) : null}
      <AgentFiles
        runId={run.id}
        expected={(whole?.file_counts.output ?? 0) > 0}
        active={active}
        named={named}
        onSelectFile={onSelectFile}
      />
      <AgentToolCalls run={run} active={active} />
      <p className="text-muted-foreground text-xs">
        {facts.join(" · ")}
        {/* The line above adds its sub-agents' cost to its own. */}
        {run.sub_runs != null && run.cost != null ? (
          <>
            {facts.length > 0 ? " · " : null}
            <RunCostReadout cost={run.cost} pricingStatus={run.cost_pricing_status} />{" "}
            {t("context.agents.ownCost")}
          </>
        ) : null}
      </p>
    </div>
  );
}
