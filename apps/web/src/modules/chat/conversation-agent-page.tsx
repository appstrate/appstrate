// SPDX-License-Identifier: Apache-2.0

import { useLayoutEffect, useMemo, useRef, useState, type Dispatch, type ReactNode } from "react";
import { ExternalLinkIcon, SquareIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun } from "@appstrate/shared-types";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import { ToolCallLine } from "@appstrate/ui/transcript/tool-call-line";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import {
  handsOverCalls,
  isFailedRunStatus,
  isTerminalRunStatus,
} from "@appstrate/ui/transcript/run-call";
import { cn } from "@appstrate/ui/cn";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { StructuredOutput } from "@appstrate/ui/components/structured-output";
import { AgentFacts, AgentTile } from "../../components/agent-line";
import { ErrorState } from "../../components/page-states";
import { TextSkeleton, Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { TranscriptReadError } from "../../components/transcript-read-error";
import type { components } from "../../api/client";
import { useFilesPaged } from "../../hooks/use-files";
import { useCancelRun } from "../../hooks/use-mutations";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useRunTranscriptIn, useTranscriptWords } from "../../hooks/use-run-transcript";
import type { TreeRun } from "../../hooks/use-run-tree";
import { producedRunFiles } from "../../lib/files";
import { formatDateField } from "../../lib/format-date";
import { runReference } from "../../lib/run-title";
import { CallLineSkeleton } from "./call-line-skeleton";
import { SubAgents } from "./conversation-agents-tab";
import { ConversationFileRow } from "./conversation-file-row";
import type { StoredPanelFile } from "../../components/side-panel/file-page";
import {
  PanelPage,
  PanelPageSection,
  PanelPageTitle,
  type PanelNav,
} from "../../components/side-panel/panel-page";
import { PanelListFooter } from "./panel-list-toolbar";
import type { ConversationSidebarAction, PanelPage as Page } from "./conversation-sidebar-state";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import {
  readShown,
  useConversationAgent,
  useConversationAgentLines,
} from "./use-conversation-lists";

/** Opens the whole of a section in place, or its page. */
function MoreButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <Button
      variant="link"
      size="sm"
      className="text-muted-foreground desktop-pointer:h-8 mx-4 h-11 self-start px-0 text-xs underline"
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

/** What the agent answered: its first four lines, then the whole of it once asked for. */
function AgentResult({ output }: { output: Record<string, unknown> }) {
  const { t } = useTranslation("chat");
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shown = content.current;
    if (!shown || whole) return;
    const observer = new ResizeObserver(() =>
      setCut(shown.offsetHeight > shown.parentElement!.offsetHeight),
    );
    observer.observe(shown);
    return () => observer.disconnect();
  }, [whole]);
  return (
    <PanelPageSection title={t("context.agents.result")}>
      <div className={cn("px-4", !whole && "max-h-20 overflow-hidden")}>
        <div ref={content}>
          <StructuredOutput value={output} schema={undefined} />
        </div>
      </div>
      {cut && !whole ? (
        <MoreButton onClick={() => setWhole(true)}>{t("context.agents.wholeResult")}</MoreButton>
      ) : null}
    </PanelPageSection>
  );
}

/** The files the agent produced, read across spaces. */
function AgentFiles({
  runId,
  expected,
  active,
  named,
  onSelectFile,
}: {
  runId: string;
  /** How many its run counts, once read: they are waited for in their place. */
  expected: number | undefined;
  active: boolean;
  named: boolean;
  onSelectFile: (file: StoredPanelFile) => void;
}) {
  const { t } = useTranslation("chat");
  const query = useFilesPaged({
    spanning: true,
    runId,
    purpose: "agent_output",
    limit: 100,
    enabled: active,
  });
  const read = readShown(query);
  if (read === "error") return <ErrorState error={query.error} compact />;
  // A read the reader may not make never starts: nothing waits for it.
  if (read === "pending") {
    return query.isFetching && expected ? <TextSkeleton lines={1} className="px-4" /> : null;
  }
  // A file chained in from an earlier run sits in the run's container too: only its own outputs.
  const files = producedRunFiles(query.data?.pages.flatMap((page) => page.data) ?? [], runId);
  if (files.length === 0 && !query.hasNextPage) return null;
  // Its run may count a file published since the list was read.
  const total = query.hasNextPage ? expected : files.length;
  return (
    <PanelPageSection title={t("common:nav.files")} count={total}>
      <div className="divide-y">
        {files.map((file) => (
          <ConversationFileRow key={file.id} file={file} named={named} onSelect={onSelectFile} />
        ))}
      </div>
      <PanelListFooter query={query} loaded={files.length} total={total} />
    </PanelPageSection>
  );
}

/** The calls drawn before the rest is asked for. */
const FIRST_CALLS = 5;

/** The agent's tool calls, off its transcript, live while it runs: each the Journal's own line. */
function AgentToolCalls({ run, active }: { run: TreeRun; active: boolean }) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const running = !isTerminalRunStatus(run.status);
  const handsOver = handsOverCalls(run);
  const transcript = useRunTranscriptIn(active ? run : null);
  const calls = useMemo(
    () =>
      transcriptItems(transcript.entries, [], { running, handsOver }).filter(
        (item): item is ToolCallItem => item.kind === "tool",
      ),
    [transcript.entries, running, handsOver],
  );
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [all, setAll] = useState(false);
  const failed = transcript.status === "error";
  const reading = transcript.status === "loading";
  if (calls.length === 0 && !failed && !reading) return null;
  return (
    <PanelPageSection
      title={t("context.agents.calls")}
      count={calls.length > 0 ? calls.length : undefined}
    >
      <div className="px-4">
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
            {calls.slice(0, all ? undefined : FIRST_CALLS).map((item) => (
              <ToolCallLine
                key={item.id}
                item={item}
                open={open[item.id] ?? false}
                onOpenChange={(next) => setOpen((prev) => ({ ...prev, [item.id]: next }))}
              />
            ))}
          </TranscriptTextContext>
        ) : reading ? (
          <Waiting>
            {["w-32", "w-40", "w-28"].map((width) => (
              <CallLineSkeleton key={width} width={width} />
            ))}
          </Waiting>
        ) : null}
      </div>
      {!all && calls.length > FIRST_CALLS ? (
        <MoreButton onClick={() => setAll(true)}>
          {t("context.agents.seeCalls", { count: calls.length })}
        </MoreButton>
      ) : null}
    </PanelPageSection>
  );
}

/** Its page, and stopping it while it goes and the reader may. */
function AgentActions({ run }: { run: TreeRun }) {
  const { t } = useTranslation("chat");
  const canIn = useRowSpaceGrants();
  const href = useRunPageHref(run);
  const cancel = useCancelRun();
  // A remote run's process runs on its caller's host: the platform cannot signal it.
  const cancellable =
    !isTerminalRunStatus(run.status) &&
    run.runOrigin !== "remote" &&
    canIn(run.spaceId, "runs:cancel");
  return (
    <>
      {href ? (
        <ArtifactAction
          icon={ExternalLinkIcon}
          label={t("context.agents.openPage")}
          type={undefined}
          render={<Link to={href} state={{ runNumber: run.runNumber }} />}
        />
      ) : null}
      {cancellable ? (
        <ArtifactAction
          icon={SquareIcon}
          label={t("context.agents.cancel")}
          disabled={cancel.isPending}
          onClick={() => cancel.mutate({ id: run.id, spaceId: run.spaceId })}
        />
      ) : null}
    </>
  );
}

function AgentPageSkeleton() {
  return (
    <Waiting className="flex flex-col gap-5 px-4 pt-4 pb-4">
      <div className="flex items-start gap-3">
        <Skeleton className="size-10 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SkeletonLine className="w-2/3 text-base" />
          <SkeletonLine className="w-1/2 text-xs" />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <SkeletonLine className="w-16 text-xs" />
        <SkeletonLine className="w-full text-sm" />
        <SkeletonLine className="w-4/5 text-sm" />
      </div>
    </Waiting>
  );
}

/**
 * An agent of the conversation, of any level: what became of it, then, each only when there is
 * something to say, its error, its result, its files, its sub-agents and its calls.
 */
export function ConversationAgentPage({
  id,
  active,
  nav,
  missing,
  onShowInThread,
  dispatch,
}: {
  id: string;
  active: boolean;
  nav: PanelNav;
  /** "See in the thread" found no line for it. */
  missing: boolean;
  onShowInThread: () => void;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { query, run, whole } = useConversationAgent(id, active);
  const lines = useConversationAgentLines(active);
  const { names } = lines;
  if (!run) {
    return (
      <PanelPage nav={nav}>
        {query.error ? <ErrorState error={query.error} compact /> : <AgentPageSkeleton />}
      </PanelPage>
    );
  }
  const title = runReference(names.agentName(run), run);
  const open = (page: Page) => dispatch({ type: "open-page", page, back: title });
  const openAgent = ({ id }: Pick<TreeRun, "id">) => open({ kind: "agent", id });
  return (
    <PanelPage
      nav={nav}
      actions={
        <>
          {/* The thread draws the agents the conversation launched itself. */}
          {run.origin_run_id === null ? (
            <ShowInThreadAction onShowInThread={onShowInThread} />
          ) : null}
          <AgentActions run={run} />
        </>
      }
    >
      <div className="flex flex-col gap-5 pb-4">
        <div>
          {missing ? <NotInThreadNote label={t("context.agents.notInThread")} /> : null}
          <PanelPageTitle
            lead={<AgentTile run={run} names={names} className="size-10" />}
            title={title}
          >
            <AgentFacts
              run={run}
              name={title}
              opening={{ onOpen: openAgent }}
              onPage
              spaced={names.spanning}
            />
          </PanelPageTitle>
        </div>
        {whole ? <AgentOutcome run={whole} /> : null}
        <AgentFiles
          runId={id}
          expected={whole?.file_counts.output}
          active={active}
          named={names.spanning}
          onSelectFile={(file) => open({ kind: "file", file })}
        />
        {run.sub_runs ? (
          <PanelPageSection title={t("context.agents.subAgents")} count={run.sub_runs.total}>
            <SubAgents of={run} lines={{ ...lines, onOpen: openAgent }} />
          </PanelPageSection>
        ) : null}
        <AgentToolCalls run={run} active={active} />
        <p className="text-muted-foreground px-4 text-xs">
          {[whole?.model_label, run.started_at && formatDateField(run.started_at)]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
    </PanelPage>
  );
}

/** Why it failed, and what it answered. */
function AgentOutcome({ run }: { run: EnrichedRun }) {
  const { t } = useTranslation("chat");
  // `output` is agent-declared, so the spec leaves it `unknown`: narrowed as the run page does.
  const result = run.result as components["schemas"]["Run"]["result"] | undefined;
  const output = result?.output as Record<string, unknown> | undefined;
  return (
    <>
      {isFailedRunStatus(run.status) && run.error ? (
        <PanelPageSection title={t("context.agents.error")}>
          <p className="px-4 text-sm break-words">{run.error}</p>
        </PanelPageSection>
      ) : null}
      {output && Object.keys(output).length > 0 ? <AgentResult output={output} /> : null}
    </>
  );
}
