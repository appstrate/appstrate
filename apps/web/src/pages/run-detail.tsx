// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useParams, useLocation, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { usePackageDetail } from "../hooks/use-packages";
import { usePackageListCrumb } from "../hooks/use-package-list-crumb";
import { useInAppLinks } from "../hooks/use-in-app-links";
import { useRun } from "../hooks/use-runs";
import { useRefreshOnPublishedFiles } from "../hooks/use-run-transcript";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { ShownRunTabContext, useRunPageLink, type RunPageState } from "../hooks/use-run-page-href";
import type { MessageRun } from "../hooks/use-run-conversation";
import { DetailBar } from "../components/detail-bar";
import { PackageIcon } from "../components/package-icon";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ResourceReadSpace } from "../components/resource-read-space";
import { RunDetailSkeleton } from "../components/loading-skeletons";
import { useReadShownRun } from "../hooks/use-run-reads";
import { useUrlModal } from "../hooks/use-url-modal";
import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { isUnreadable } from "../api/errors";
import { formatDateField } from "../lib/format-date";
import { conversationKey } from "../lib/run-conversation";
import { agentsKeys, runConversationKeys } from "../lib/query-keys";
import { inlineRunDisplayName, runPageTitle, runReference } from "../lib/run-title";
import { shownRunStatus } from "../lib/shown-run-status";
import { RunActions } from "../components/run-detail/run-actions";
import { RunMessageNotice } from "../components/run-detail/run-message-notice";
import { createThreadDrafts, ThreadDraftsContext } from "../components/run-thread/thread-drafts";
import { RunSidePanel } from "../components/run-detail/run-panel";
import { RunPanelToggle } from "../components/run-detail/run-panel-frame";
import { RunTab } from "../components/run-detail/run-tab";
import { useRunPanel, type RunPanel } from "../components/run-detail/use-run-panel";
import { useRunView } from "../components/run-detail/use-run-view";
import { shownPage } from "../components/side-panel/stacked-page";
import { RunJournal } from "../components/run-thread/run-journal";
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
import { lineShown, OVERVIEW_HASH, TURNS_PARAM } from "../lib/run-panel";
import { traceOpening } from "../lib/run-trace";
import { isQueryInFlight } from "../lib/query-state";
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

  const qc = useQueryClient();

  useReadShownRun(run);

  // The panel alone draws its memory.
  const { state, dispatch } = panel;
  const shown = state.pagesOf === runId ? shownPage(state.pages) : null;
  const view = useRunView(run, { memories: state.open });
  const { run: enrichedRun, ancestors, transcript } = view;
  const runHref = useRunPageLink();
  const agentName = useRunAgentName({ enabled: run.root_run_id != null });
  const turns = useUrlModal(TURNS_PARAM);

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
          page: state.open ? shown : null,
          onOpen: (opened, page) => {
            if (opened.id === addressed) return panel.showPage(page);
            // A line is read over its run's Trace.
            const href = runHref(opened, page.kind === "line" ? "trace" : undefined);
            if (!href) return;
            dispatch({ type: "show-page", runId: opened.id, page, moves: true });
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
      <RunSidePanel panel={panel} run={enrichedRun} title={title}>
        <RunTab
          tab={panel.tab}
          view={view}
          title={title}
          turnsDetail={{
            open: turns.value !== null,
            onOpen: () => turns.open(),
            onClose: turns.close,
          }}
          // It starts afresh on the line or the filter an address names.
          trace={{
            key: location.search,
            opening: traceOpening(location.search),
            over: lineShown(state, runId),
          }}
          onSelectTab={panel.selectTab}
          onOpenLine={(id, among) =>
            dispatch({ type: "open-page", page: { kind: "line", id, among } })
          }
          onOpenFile={(file) => dispatch({ type: "open-page", page: { kind: "file", file } })}
        />
      </RunSidePanel>
    </div>
  );
}
