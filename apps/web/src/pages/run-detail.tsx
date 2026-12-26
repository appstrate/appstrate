// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useParams, useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useStore } from "zustand";
import { usePackageDetail } from "../hooks/use-packages";
import { usePackageListCrumb } from "../hooks/use-package-list-crumb";
import { agentLaunchRefusal } from "../hooks/use-agent-readiness";
import { useRun } from "../hooks/use-runs";
import { useRefreshOnPublishedFiles, useRunTranscriptIn } from "../hooks/use-run-transcript";
import { useRunLauncher, useCancelRun } from "../hooks/use-mutations";
import { openingAnswer } from "../hooks/use-given-answer";
import { useReplyToRun } from "../hooks/use-reply-to-run";
import { useRunInTree } from "../hooks/use-run-in-tree";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { useRunPageLink } from "../hooks/use-run-page-href";
import { useRunRealtime, type RunMetricEvent } from "../hooks/use-realtime";
import { usePermissions } from "../hooks/use-permissions";
import { RunModal } from "../components/run-modal";
import { RunLaunchRecovery } from "../components/run-launch-recovery";
import { DetailBar } from "../components/detail-bar";
import { HeaderActionButton } from "../components/header-action-button";
import { PackageIcon } from "../components/package-icon";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { RunDetailSkeleton } from "../components/loading-skeletons";
import { useReadShownRun } from "../hooks/use-run-reads";
import { ACTIVE_RUN_STATUSES, type AgentListItem, type EnrichedRun } from "@appstrate/shared-types";
import type { components } from "../api/client";
import { formatDateField } from "../lib/format-date";
import { searchOf } from "../lib/url-search";
import { replayLaunch } from "../lib/run-launch";
import { turnReplayRefusal } from "../lib/run-turns";
import { conversationKey } from "../lib/run-conversation";
import { useRunMemories, useRunPinned } from "../hooks/use-persistence";
import { agentsKeys, runKeys } from "../lib/query-keys";
import { inlineRunDisplayName, runPageTitle, runReference } from "../lib/run-title";
import { shownRunStatus } from "../lib/shown-run-status";
import { useTabWithHash } from "../hooks/use-tab-with-hash";
import { RunHeaderActions } from "../components/run-detail/run-header-actions";
import { RunMessageNotice } from "../components/run-detail/run-message-notice";
import { NO_THREAD_DRAFTS, ThreadDraftsContext } from "../components/run-thread/thread-drafts";
import { RunExecutionView } from "../components/run-detail/run-execution-view";
import { RunResultsView } from "../components/run-detail/run-results-view";
import { RunSnapshotInspector } from "../components/run-detail/run-snapshot-inspector";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import {
  createTranscriptHolder,
  TranscriptHolderContext,
} from "@appstrate/ui/transcript/use-transcript";
import { ArrowRight, LayoutGrid, FileText, ScrollText } from "lucide-react";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../components/detail-tabs";
import { RunStatusBadge } from "../components/status-badge";
import { RunProvenanceBadges } from "../components/run-provenance-badges";
import { SubRunsPill } from "../components/sub-runs-pill";
import { RunOriginLink, RunParentLink } from "../components/run-detail/run-parent-link";
import { RunChatLink } from "../components/run-chat-link";
import {
  transcriptCounts,
  transcriptItems,
  type TranscriptFilter,
} from "@appstrate/ui/transcript/rows";
import { pendingQuestion } from "../lib/pending-question";
import { runLaunches, runTurnRows, transcriptOutput } from "../lib/run-transcript-facts";
import { JOURNAL_FILTER_PARAM, parseJournalFilter } from "../lib/run-journal";
import { isQueryInFlight } from "../lib/query-state";
import { findModelFallback } from "../lib/run-model-fallback";
import { findRunErrorReason } from "../lib/run-error";
import { useStudioPath, useCurrentSpaceId, useCurrentOrgId } from "../hooks/use-scope";
import { authStore } from "../stores/auth-store";
import { packageRest, RUN_THREAD_HASH } from "../lib/addresses";

const RUN_DETAIL_TABS = ["overview", "journal", "results"] as const;
type RunDetailTab = (typeof RUN_DETAIL_TABS)[number];

/** Read in the run's own space (`ResourceReadSpace`). */
export function RunDetailPage() {
  const { runId = "" } = useParams<{ runId: string }>();
  // Every word its thread is drawn with: one still to load would suspend what is on screen.
  useTranslation(["agents", "common", "chat"]);
  return (
    <ResourceReadSpace kind="run" id={runId} pending={<RunDetailSkeleton />}>
      <RunRead runId={runId} />
    </ResourceReadSpace>
  );
}

function RunRead({ runId }: { runId: string }) {
  const query = useRun(runId);
  const { data: run, error, isPlaceholderData } = query;
  if (isQueryInFlight(query)) return <RunDetailSkeleton />;
  if (error || !run) return <UnreadableDetail kind="run" id={runId} error={error} />;
  return (
    <ExchangeScope key={conversationKey(run)}>
      <RunDetailBody run={run} partial={isPlaceholderData} />
    </ExchangeScope>
  );
}

/**
 * One exchange: moving along it changes the run shown, and keeps the page, the transcripts it read
 * and what is being written in it.
 */
function ExchangeScope({ children }: { children: ReactNode }) {
  const [transcripts] = useState(createTranscriptHolder);
  const drafts = useState(NO_THREAD_DRAFTS);
  return (
    <TranscriptHolderContext value={transcripts}>
      <ThreadDraftsContext value={drafts}>{children}</ThreadDraftsContext>
    </TranscriptHolderContext>
  );
}

/** `partial`: a list's row stands in for the run until it is read. */
function RunDetailBody({ run, partial }: { run: EnrichedRun; partial: boolean }) {
  const { t } = useTranslation(["agents", "common"]);
  const studio = useStudioPath();
  const { scope, name } = useParams<{ scope: string; name: string }>();
  const runId = run.id;
  const packageId = `${scope}/${name}`;
  const listCrumb = usePackageListCrumb("agent", packageId);
  // Skip the agent detail fetch for inline shadow packages — the shadow is
  // filtered from catalog endpoints so the query would 404 on every view.
  const isInlinePath = packageId.startsWith("@inline/");
  const location = useLocation();
  const navigate = useNavigate();
  const stateNumber = (location.state as { runNumber?: number } | null)?.runNumber;
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const { can, ready: permissionsReady } = usePermissions();
  const canReadAgent = can("agents:read");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  // A run PROVES the agent was active here once; it does not prove it still is.
  // Deactivating is an ordinary, reversible gesture now, so "Relancer" answers
  // to the same gate as the detail page's Run button and the card's launcher —
  // said before the click rather than collected as a 404 after it. The verdict
  // rides this very response (`AgentDetail.active`), resolved for the space the
  // page is read from; the Re-run control renders only once it has landed.
  const { data: agent } = usePackageDetail("agent", isInlinePath ? undefined : packageId);
  const [tab, setTab] = useTabWithHash(RUN_DETAIL_TABS, "overview");
  const runNumber = run.runNumber ?? stateNumber;
  const journalFilter = parseJournalFilter(
    new URLSearchParams(location.search).get(JOURNAL_FILTER_PARAM),
  );
  // A tab of this run, the journal on `filter`; the rest of the query stays.
  const openTab = (hash: typeof RUN_THREAD_HASH | "#results", filter?: TranscriptFilter) => {
    const search = new URLSearchParams(location.search);
    if (filter) search.set(JOURNAL_FILTER_PARAM, filter);
    else search.delete(JOURNAL_FILTER_PARAM);
    navigate({ pathname: location.pathname, search: searchOf(search), hash });
  };

  // `useGlobalRunSync` (mounted in the Work shell) patches `run.status` directly
  // into the React Query cache from the LISTEN/NOTIFY stream, so reading
  // `run.status` is sufficient — no local mirror needed.
  const isRunning = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);

  const transcript = useRunTranscriptIn(run);
  const transcriptLoading = transcript.status === "loading";
  useRefreshOnPublishedFiles(transcript, runId, spaceId);

  const qc = useQueryClient();

  useReadShownRun(run);

  // A re-run runs where the run ran: its own space (the page's read space under all).
  const launcher = useRunLauncher(packageId);
  const cancelRun = useCancelRun();
  const reply = useReplyToRun();
  // Both hold for the run they were asked for.
  const [rerunRequested, setRerunRequested] = useState<string | null>(null);
  const [answering, setAnswering] = useState<string | null>(null);
  const handsOver = handsOverCalls(run);
  const facts = useMemo(() => {
    const items = transcriptItems(transcript.entries, [], {
      running: isRunning,
      handsOver,
    });
    return {
      structuredOutput: transcriptOutput(transcript.entries),
      turnRows: runTurnRows(transcript.entries),
      journalCounts: transcriptCounts(items),
      handedOver: items.some(
        (item) => item.kind === "tool" && item.client && item.state === "handed_over",
      ),
      externalResults: items.flatMap((item) =>
        item.kind === "client_result" && !item.answer ? [item] : [],
      ),
      answer: openingAnswer(items),
      launches: runLaunches(transcript.entries),
    };
  }, [transcript.entries, isRunning, handsOver]);
  const { structuredOutput, turnRows, journalCounts, handedOver } = facts;
  const { externalResults, answer, launches } = facts;

  // An unreadable transcript cannot say what the run launched.
  const launched = transcript.status === "error" ? null : launches;
  const inTree = useRunInTree(run, launched);
  const { ancestors } = inTree;
  const runHref = useRunPageLink();
  const agentName = useRunAgentName({ enabled: run.root_run_id != null });

  // `EnrichedRun.result` mirrors the jsonb column as `unknown`; the generated
  // OpenAPI schema is the authority on its shape, so narrow to that rather
  // than re-declaring the fields here. `output` is deliberately `unknown` in
  // the spec (agent-declared), so it still needs a local narrowing.
  const execResult = run.result as components["schemas"]["Run"]["result"];
  const finalOutput =
    structuredOutput || (execResult?.output as Record<string, unknown> | undefined) || null;
  const hasOutput = !!finalOutput && Object.keys(finalOutput).length > 0;
  const modelFallback = useMemo(() => findModelFallback(transcript.entries), [transcript.entries]);
  const errorReason = useMemo(() => findRunErrorReason(transcript.entries), [transcript.entries]);
  // Run-level memory rows (only those touched during this run).
  const { data: runMemories, isLoading: memoriesLoading } = useRunMemories(packageId, runId);
  const { data: runPinned, isLoading: pinnedLoading } = useRunPinned(packageId, runId);
  const memoryLoading = memoriesLoading || pinnedLoading;
  const runMemoryCount = (runMemories?.length ?? 0) + (runPinned?.length ?? 0);
  const hasRunMemory = runMemoryCount > 0;
  const hasDurableResults =
    hasOutput || !!run.final_message || run.file_counts.output > 0 || hasRunMemory;

  // Per-run SSE for live metric updates. Status patches
  // come from `useGlobalRunSync` (mounted in the Work shell), which writes
  // directly into the same `["run", orgId, spaceId, runId]`
  // cache key and re-reads what the end of a run settles. A message's
  // frames reach this stream alone, which then does both.
  useRunRealtime(isRunning ? runId : null, {
    onMetric: useCallback(
      (metric: RunMetricEvent) => {
        // Patch the cached run row with the running token usage + cost
        // so the overview's Usage card (`run-snapshot-inspector.tsx`)
        // reflects live progress without polling.
        // `runs.cost` is the cached aggregate written at finalize on
        // the server; mid-run we render the broadcaster's
        // `cost_so_far` instead. The next terminal-status invalidation
        // refetches the canonical row so this in-cache shadow is
        // bounded by the run's lifetime.
        //
        // The provenance is patched WITH the number, never separately: a
        // live `cost` paired with the stale (or absent) status of the
        // previous read is how a run nothing could price ends up showing a
        // confident $0.0000 for its whole duration.
        qc.setQueryData<EnrichedRun>(runKeys.detail(orgId, spaceId, runId), (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            token_usage: metric.tokenUsage ?? prev.token_usage,
            cost: metric.costSoFar,
            cost_pricing_status: metric.costPricingStatus,
          };
        });
      },
      [qc, orgId, spaceId, runId],
    ),
  });

  // Only the caller that executes the run's external tools can send them, or their results, again.
  const clientToolsRefusal = run.client_tools === null ? null : "run.rerunClientTools";
  // The server replays an input for who may read it, or launched the run.
  const inputUnreadable = !canReadAgent && run.userId !== viewerId;
  const rerunRefusal = agent
    ? (agentLaunchRefusal(agent) ??
      clientToolsRefusal ??
      (inputUnreadable ? "run.rerunInputUnreadable" : turnReplayRefusal(run, agent)))
    : null;

  const enrichedRun = inTree.run;
  const knownAgent = qc
    .getQueryData<AgentListItem[]>(agentsKeys.list(orgId, spaceId))
    ?.find((candidate) => candidate.id === packageId);
  const knownAgentName = knownAgent?.display_name;
  // The agent's own tile, as its page and its cards draw it. An inline run has
  // no agent to read it from and gets the default tile.
  const identity = isInlinePath ? undefined : (agent ?? knownAgent);
  const date = run.started_at ? formatDateField(run.started_at) : "";
  const isInline = enrichedRun.package_ephemeral;
  // A message is sent again from its conversation.
  const conversationId = run.message_session_id;
  const canRerun =
    !isRunning && !isInline && !conversationId && !!agent && permissionsReady && can("agents:run");
  const rerunOpen = rerunRequested === runId && canRerun && !rerunRefusal;
  const inlineName = inlineRunDisplayName(enrichedRun.agent_name, t("runs.inlineBadge"));

  // Where this run sits in the header trail: under its agent's runs, or under
  // the runs list for an inline run, which has no agent page. A sub-run sits
  // under the runs that led to it instead.
  const isSubRun = run.root_run_id != null;
  const parent = ancestors[ancestors.length - 1];
  const firstCrumb = isInline ? { label: t("runs.title"), href: studio("runs") } : listCrumb;
  const trail = isSubRun
    ? [
        firstCrumb,
        ...ancestors.map((ancestor) => ({
          label: runReference(agentName(ancestor), ancestor),
          href: runHref(ancestor),
        })),
      ]
    : isInline
      ? [firstCrumb]
      : [
          firstCrumb,
          // The name the agents list already holds stands in while the detail
          // loads; the id is the fallback for an agent with no name, never a
          // placeholder for one whose name is still on its way.
          {
            label: agent?.display_name || knownAgentName || packageId,
            href: `${studio(packageRest("agent", packageId))}#runs`,
          },
        ];

  const runCrumbLabel = runNumber
    ? t("run.breadcrumb", { number: runNumber })
    : date || runId.slice(0, 8) || "";
  const title = runPageTitle({
    isInline,
    inlineName,
    numberedTitle: runCrumbLabel,
  });
  // On the Journal, the card of a question that waits says what its reader may do.
  const pending = partial ? null : pendingQuestion(run, viewerId);
  const reads = tab === "journal" && pending !== null;
  const onReply =
    pending === "answer"
      ? () => {
          setAnswering(runId);
          openTab(RUN_THREAD_HASH);
        }
      : run.can_reply
        ? () => reply.mutate(runId)
        : undefined;
  const tabs: DetailTab<RunDetailTab>[] = [
    { value: "overview", label: t("run.tabOverview"), icon: LayoutGrid },
    { value: "journal", label: t("run.tabJournal"), icon: ScrollText },
    { value: "results", label: t("run.tabResults"), icon: FileText },
  ];

  return (
    <DetailTabs
      value={tab}
      onChange={(next) => {
        setAnswering(null);
        setTab(next);
      }}
    >
      <DetailBar
        icon={
          <PackageIcon
            type="agent"
            id={packageId}
            name={identity?.display_name}
            icon={identity?.icon}
            color={identity?.color}
          />
        }
        title={title}
        trail={trail}
        current={isSubRun ? runReference(agentName(run), run) : undefined}
        tabs={tabs}
        badge={
          <>
            {/* No unread dot here: this page is the reading. */}
            <RunStatusBadge status={shownRunStatus(enrichedRun)} />
            <RunProvenanceBadges run={enrichedRun} />
            <SubRunsPill subRuns={enrichedRun.sub_runs} />
            {isSubRun ? (
              // The trail names it from `md`: on a phone it keeps its last segment alone.
              parent && (
                <RunParentLink parent={parent} spaceId={run.spaceId} className="md:hidden" />
              )
            ) : (
              <RunOriginLink run={enrichedRun} />
            )}
            <RunChatLink run={enrichedRun} />
          </>
        }
        actions={
          <RunHeaderActions
            onReply={reads ? undefined : onReply}
            replyPending={reply.isPending}
            canRerun={canRerun}
            rerunRefusal={rerunRefusal ? t(rerunRefusal) : null}
            // Hidden for remote-origin runs: the process runs on the caller's
            // host and the platform cannot signal it.
            canCancel={isRunning && enrichedRun.runOrigin !== "remote" && can("runs:cancel")}
            rerunPending={launcher.isPending}
            cancelPending={cancelRun.isPending}
            onRerun={() => {
              if (canReadAgent) setRerunRequested(runId);
              // The API conceals resolved input from runners: replay that
              // snapshot server-side, keeping its parameters.
              else launcher.launch(replayLaunch(run, agent?.home_writable, null), spaceId);
            }}
            onCancel={() => cancelRun.mutate({ id: runId, spaceId: run.spaceId })}
          />
        }
      />

      {agent && canReadAgent && (
        <RunModal
          open={rerunOpen}
          onClose={() => setRerunRequested(null)}
          agent={agent}
          onSubmit={(input) =>
            launcher.launch(replayLaunch(run, agent.home_writable, input), spaceId)
          }
          isPending={launcher.isPending}
          initialInput={(run.input as Record<string, unknown>) ?? undefined}
        />
      )}

      <RunLaunchRecovery
        launcher={launcher}
        packageId={packageId}
        integrationEntries={agent?.dependencies.integrations}
      />

      <RunMessageNotice runId={run.id} />

      <div className="overflow-visible" data-run-detail-surface>
        <DetailTabPanel value="overview">
          <RunSnapshotInspector
            run={enrichedRun}
            turns={turnRows}
            journalCounts={journalCounts}
            below={inTree.below}
            mcpLaunches={launched && launched.mcpRuns}
            externalResults={externalResults}
            answer={answer}
            structuredOutput={finalOutput}
            memoryChangeCount={runMemoryCount}
            journalLoading={transcriptLoading}
            memoryLoading={memoryLoading}
            modelFallback={modelFallback}
            errorReason={errorReason}
            onOpenJournal={(filter) => openTab(RUN_THREAD_HASH, filter)}
            onOpenResults={() => openTab("#results")}
          />
        </DetailTabPanel>

        <DetailTabPanel value="journal">
          <RunExecutionView
            run={enrichedRun}
            transcript={transcript}
            agentName={agent?.display_name || knownAgentName || packageId}
            answering={answering === runId}
            initialFilter={journalFilter}
            headerActions={
              run.status === "success" && hasDurableResults ? (
                <HeaderActionButton onClick={() => setTab("results")}>
                  {t("run.viewResults")}
                  <ArrowRight className="size-3.5" />
                </HeaderActionButton>
              ) : undefined
            }
          />
        </DetailTabPanel>

        <DetailTabPanel value="results" framed>
          <RunResultsView
            run={enrichedRun}
            packageId={packageId}
            output={finalOutput}
            hasRunMemory={hasRunMemory}
            isRunning={isRunning}
            handedOver={handedOver}
            outputLoading={transcriptLoading}
            memoryLoading={memoryLoading}
          />
        </DetailTabPanel>
      </div>
    </DetailTabs>
  );
}
