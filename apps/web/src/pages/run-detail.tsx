// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useParams, useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { usePackageDetail } from "../hooks/use-packages";
import { usePackageListCrumb } from "../hooks/use-package-list-crumb";
import { useInAppLinks } from "../hooks/use-in-app-links";
import { useRun } from "../hooks/use-runs";
import { useRefreshOnPublishedFiles, useRunTranscriptIn } from "../hooks/use-run-transcript";
import { useRunInTree } from "../hooks/use-run-in-tree";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { ShownRunTabContext, useRunPageLink, type RunPageState } from "../hooks/use-run-page-href";
import { useRunRealtime, type RunMetricEvent } from "../hooks/use-realtime";
import type { MessageRun } from "../hooks/use-run-conversation";
import { DetailBar } from "../components/detail-bar";
import { PackageIcon } from "../components/package-icon";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { RunDetailSkeleton } from "../components/loading-skeletons";
import { useReadShownRun } from "../hooks/use-run-reads";
import { ACTIVE_RUN_STATUSES, type AgentListItem, type EnrichedRun } from "@appstrate/shared-types";
import type { components } from "../api/client";
import { isUnreadable } from "../api/errors";
import { formatDateField } from "../lib/format-date";
import { conversationKey } from "../lib/run-conversation";
import { useRunMemories, useRunPinned } from "../hooks/use-persistence";
import { agentsKeys, runConversationKeys, runKeys } from "../lib/query-keys";
import { inlineRunDisplayName, runPageTitle, runReference } from "../lib/run-title";
import { shownRunStatus } from "../lib/shown-run-status";
import { RunActions } from "../components/run-detail/run-actions";
import { RunMessageNotice } from "../components/run-detail/run-message-notice";
import { createThreadDrafts, ThreadDraftsContext } from "../components/run-thread/thread-drafts";
import { RunSidePanel } from "../components/run-detail/run-panel";
import { RunPanelToggle } from "../components/run-detail/run-panel-frame";
import { useRunPanel, type RunPanel } from "../components/run-detail/use-run-panel";
import { RunResultsView } from "../components/run-detail/run-results-view";
import { RunSnapshotInspector } from "../components/run-detail/run-snapshot-inspector";
import { RunTrace } from "../components/run-detail/run-trace";
import { shownPage } from "../components/side-panel/stacked-page";
import { RunJournal } from "../components/run-thread/run-journal";
import { handsOverCalls } from "@appstrate/ui/transcript/run-call";
import {
  createTranscriptHolder,
  TranscriptHolderContext,
  type TranscriptReading,
} from "@appstrate/ui/transcript/use-transcript";
import { RunStatusBadge } from "../components/status-badge";
import { RunProvenanceBadges } from "../components/run-provenance-badges";
import { SubRunsPill } from "../components/sub-runs-pill";
import { RunOriginLink, RunParentLink } from "../components/run-detail/run-parent-link";
import { RunChatLink } from "../components/run-chat-link";
import { THREAD_WIDTH_CLASS } from "@appstrate/ui/transcript/turn";
import { cn } from "@appstrate/ui/cn";
import { transcriptCounts, transcriptItems } from "@appstrate/ui/transcript/rows";
import {
  runLaunches,
  runTurnRows,
  transcriptOutput,
  transcriptOutputCall,
} from "../lib/run-transcript-facts";
import { OVERVIEW_HASH, type RunPanelTab } from "../lib/run-panel";
import { isQueryInFlight } from "../lib/query-state";
import { findModelFallback } from "../lib/run-model-fallback";
import { findRunErrorReason } from "../lib/run-error";
import { useStudioPath, useCurrentSpaceId, useCurrentOrgId } from "../hooks/use-scope";
import { packageRest } from "../lib/addresses";

/** Read in the run's own space (`ResourceReadSpace`). */
export function RunDetailPage() {
  const { runId = "" } = useParams<{ runId: string }>();
  // Every word its thread is drawn with: one still to load would suspend what is on screen.
  useTranslation(["agents", "common", "chat"]);
  const panel = useRunPanel(runId);
  return (
    <ShownRunTabContext value={panel.state.open ? panel.tab : null}>
      <ResourceReadSpace kind="run" id={runId} pending={<RunDetailSkeleton panel={panel} />}>
        <RunRead runId={runId} panel={panel} />
      </ResourceReadSpace>
    </ShownRunTabContext>
  );
}

/** Another run of the exchange on screen takes its place once it is read. */
function RunRead({ runId, panel }: { runId: string; panel: RunPanel }) {
  const query = useRun(runId);
  const { data, error, isPlaceholderData } = query;
  const orgId = useCurrentOrgId();
  const qc = useQueryClient();
  const [last, setLast] = useState<EnrichedRun | null>(null);
  if (data && !isPlaceholderData && data !== last) setLast(data);
  const inFlight = isQueryInFlight(query);
  const { exchange } = (useLocation().state ?? {}) as RunPageState;
  const isOfExchange = (key: string) =>
    exchange === key ||
    !!qc
      .getQueryData<MessageRun[]>(runConversationKeys.of(orgId, key))
      ?.some(({ id }) => id === runId);
  const held =
    last && (inFlight || isPlaceholderData) && isOfExchange(conversationKey(last)) ? last : null;
  if (inFlight && !held) return <RunDetailSkeleton panel={panel} />;
  const run = held ?? data;
  // A run on screen outlives a read that failed for another reason: what is being written stays.
  if (!run || isUnreadable(error)) return <UnreadableDetail kind="run" id={runId} error={error} />;
  return (
    <ExchangeScope key={conversationKey(run)}>
      <RunDetailBody run={run} panel={panel} />
    </ExchangeScope>
  );
}

/**
 * One exchange: moving along it changes the run shown, and keeps the page, the transcripts it read
 * and what is being written in it.
 */
function ExchangeScope({ children }: { children: ReactNode }) {
  const [transcripts] = useState(createTranscriptHolder);
  const [drafts] = useState(createThreadDrafts);
  return (
    <TranscriptHolderContext value={transcripts}>
      <ThreadDraftsContext value={drafts}>{children}</ThreadDraftsContext>
    </TranscriptHolderContext>
  );
}

/** Keyed by its run: what one published says nothing of the next. */
function RefreshPublishedFiles({
  run,
  transcript,
}: {
  run: EnrichedRun;
  transcript: TranscriptReading;
}) {
  useRefreshOnPublishedFiles(transcript, run.id, run.spaceId);
  return null;
}

/** The Journal of the run's exchange, and beside it what `panel` shows of the run. */
function RunDetailBody({ run, panel }: { run: EnrichedRun; panel: RunPanel }) {
  const { t } = useTranslation(["agents", "common"]);
  const studio = useStudioPath();
  const {
    scope,
    name,
    runId: addressed,
  } = useParams<{ scope: string; name: string; runId: string }>();
  const runId = run.id;
  const packageId = `${scope}/${name}`;
  const listCrumb = usePackageListCrumb("agent", packageId);
  // Skip the agent detail fetch for inline shadow packages — the shadow is
  // filtered from catalog endpoints so the query would 404 on every view.
  const isInlinePath = packageId.startsWith("@inline/");
  const location = useLocation();
  const navigate = useNavigate();
  const followLink = useInAppLinks();
  const stateNumber = (location.state as { runNumber?: number } | null)?.runNumber;
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const { data: agent, isLoading: agentLoading } = usePackageDetail(
    "agent",
    isInlinePath ? undefined : packageId,
  );
  const runNumber = run.runNumber ?? stateNumber;

  // `useGlobalRunSync` (mounted in the Work shell) patches `run.status` directly
  // into the React Query cache from the LISTEN/NOTIFY stream, so reading
  // `run.status` is sufficient — no local mirror needed.
  const isRunning = (ACTIVE_RUN_STATUSES as ReadonlySet<string>).has(run.status);

  const transcript = useRunTranscriptIn(run);
  const transcriptLoading = transcript.status === "loading";

  const qc = useQueryClient();

  useReadShownRun(run);

  const handsOver = handsOverCalls(run);
  const facts = useMemo(() => {
    const items = transcriptItems(transcript.entries, [], {
      running: isRunning,
      handsOver,
    });
    return {
      structuredOutput: transcriptOutput(transcript.entries),
      outputCall: transcriptOutputCall(items),
      turnRows: runTurnRows(transcript.entries),
      counts: transcriptCounts(items),
      handedOver: items.some(
        (item) => item.kind === "tool" && item.client && item.state === "handed_over",
      ),
      externalResults: items.flatMap((item) =>
        item.kind === "client_result" && !item.answer ? [item] : [],
      ),
      launches: runLaunches(transcript.entries),
    };
  }, [transcript.entries, isRunning, handsOver]);
  const { structuredOutput, turnRows, counts, handedOver } = facts;
  const { externalResults, launches, outputCall } = facts;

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
  const modelFallback = useMemo(() => findModelFallback(transcript.entries), [transcript.entries]);
  const errorReason = useMemo(() => findRunErrorReason(transcript.entries), [transcript.entries]);
  // Run-level memory rows (only those touched during this run), which the panel alone draws.
  const { state, dispatch, openFile } = panel;
  const { data: runMemories, isLoading: memoriesLoading } = useRunMemories(packageId, runId, {
    enabled: state.open,
  });
  const { data: runPinned, isLoading: pinnedLoading } = useRunPinned(packageId, runId, {
    enabled: state.open,
  });
  const memoryLoading = memoriesLoading || pinnedLoading;
  const runMemoryCount = (runMemories?.length ?? 0) + (runPinned?.length ?? 0);
  const hasRunMemory = runMemoryCount > 0;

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
  const renderTab = (tab: RunPanelTab) => {
    switch (tab) {
      case "overview":
        return (
          <RunSnapshotInspector
            run={enrichedRun}
            turns={turnRows}
            counts={counts}
            below={inTree.below}
            mcpLaunches={launched && launched.mcpRuns}
            externalResults={externalResults}
            structuredOutput={finalOutput}
            memoryChangeCount={runMemoryCount}
            transcriptLoading={transcriptLoading}
            memoryLoading={memoryLoading}
            modelFallback={modelFallback}
            errorReason={errorReason}
            onOpenTrace={(filter) => panel.selectTab("trace", filter)}
            onOpenResults={() => panel.selectTab("results")}
            onOpenFile={openFile}
          />
        );
      case "results":
        return (
          <RunResultsView
            run={enrichedRun}
            packageId={packageId}
            output={finalOutput}
            outputCall={outputCall}
            hasRunMemory={hasRunMemory}
            isRunning={isRunning}
            handedOver={handedOver}
            outputLoading={transcriptLoading}
            memoryLoading={memoryLoading}
            onOpenFile={openFile}
          />
        );
      case "trace":
        return (
          // It starts afresh on the line or the filter an address names.
          <RunTrace
            key={location.search}
            run={enrichedRun}
            transcript={transcript}
            left={state.line}
            onOpenLine={(id, among) =>
              dispatch({ type: "open-page", page: { kind: "line", id, among } })
            }
            onOpenFile={openFile}
          />
        );
    }
  };

  return (
    // The Work shell gives such a page its whole height, and none of its column.
    <div data-page-fill className="flex min-h-80 flex-1 flex-col" onClick={followLink}>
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
          <RunActions
            key={runId}
            run={run}
            packageId={packageId}
            agent={agent}
            agentLoading={agentLoading}
          />
        }
        panelToggle={<RunPanelToggle panel={panel} />}
      />

      <RefreshPublishedFiles key={runId} run={run} transcript={transcript} />
      <div className={cn("mx-auto px-4 pt-4 empty:hidden", THREAD_WIDTH_CLASS)}>
        <RunMessageNotice runId={run.id} />
      </div>
      <RunJournal
        run={enrichedRun}
        agentName={agent?.display_name || knownAgentName || packageId}
        panel={{
          tab: state.open ? panel.tab : null,
          page: (state.open && state.pagesOf === runId && shownPage(state.pages)) || null,
          onOpen: (opened, page) => {
            dispatch({ type: "show-page", runId: opened.id, page });
            const href = opened.id !== addressed && runHref(opened);
            if (!href) return;
            void navigate(href, { state: { runNumber: opened.runNumber } });
          },
          onOpenTab: (opened, tab) => {
            if (opened.id === addressed) return () => panel.selectTab(tab);
            const href = runHref(opened, tab);
            if (!href) return undefined;
            const named = tab === "overview" ? href + OVERVIEW_HASH : href;
            return () => void navigate(named, { state: { runNumber: opened.runNumber } });
          },
        }}
      />
      <RunSidePanel
        panel={panel}
        run={enrichedRun}
        title={title}
        transcript={transcript}
        renderTab={renderTab}
      />
    </div>
  );
}
