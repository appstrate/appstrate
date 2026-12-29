// SPDX-License-Identifier: Apache-2.0

import { useState, type Dispatch } from "react";
import { ExternalLinkIcon, SquareIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { EnrichedRun } from "@appstrate/shared-types";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@appstrate/ui/components/tabs";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import type { TranscriptFilter } from "@appstrate/ui/transcript/rows";
import { AgentFacts, AgentTile } from "../../components/agent-line";
import { RunTabSkeleton, Waiting } from "../../components/loading-skeletons";
import { ErrorState } from "../../components/page-states";
import { MissingLinePage, RunLinePage } from "../../components/run-detail/line-page";
import { useRunTabs } from "../../components/run-detail/use-run-panel";
import { RunTab } from "../../components/run-detail/run-tab";
import { useRunView } from "../../components/run-detail/use-run-view";
import type { OpenFile } from "../../components/side-panel/file-page";
import { PanelPage, PanelPageTitle, type PanelNav } from "../../components/side-panel/panel-page";
import { SkeletonLine } from "../../components/skeleton-line";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useCancelRun } from "../../hooks/use-mutations";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useRefreshOnPublishedFiles } from "../../hooks/use-run-transcript";
import type { TreeRun } from "../../hooks/use-run-tree";
import { useRun } from "../../hooks/use-runs";
import type { RunPanelTab } from "../../lib/run-panel";
import { runReference } from "../../lib/run-title";
import type { ConversationSidebarAction, PanelPage as Page } from "./conversation-sidebar-state";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import { useConversationAgent, useConversationAgentNames } from "./use-conversation-lists";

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
    <>
      <Waiting className="flex items-start gap-3 px-4 pt-4 pb-14">
        <Skeleton className="size-10 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SkeletonLine className="w-2/3 text-base" />
          <SkeletonLine className="w-1/2 text-xs" />
        </div>
      </Waiting>
      <RunTabSkeleton tab="overview" />
    </>
  );
}

/** Opens a page over the agent's. */
type OpenPage = (page: Page) => void;

/** What `tab` holds of the agent, read in its own space: the page's of the run. */
function AgentTab({
  run,
  title,
  tab,
  filter,
  over,
  onSelectTab,
  onOpen,
}: {
  run: EnrichedRun;
  title: string;
  tab: RunPanelTab;
  /** What the Trace opens on. */
  filter: TranscriptFilter | undefined;
  /** The line of its Trace whose page shows. */
  over: string | null;
  onSelectTab: (tab: RunPanelTab, filter?: TranscriptFilter) => void;
  onOpen: OpenPage;
}) {
  const view = useRunView(run, { memories: true });
  const [turns, setTurns] = useState(false);
  useRefreshOnPublishedFiles(view.transcript, run.id, run.spaceId);
  const line = { kind: "line", runId: run.id } as const;
  return (
    <RunTab
      tab={tab}
      view={view}
      title={title}
      turnsDetail={{ open: turns, onOpen: () => setTurns(true), onClose: () => setTurns(false) }}
      trace={{ key: run.id, opening: { filter }, over }}
      onSelectTab={onSelectTab}
      onOpenLine={(id, among) => onOpen({ ...line, id, among })}
      onOpenOutput={(id) => {
        onSelectTab("trace");
        onOpen({ ...line, id });
      }}
      onOpenRun={({ id }) => onOpen({ kind: "agent", id })}
      onOpenFile={(file) => onOpen({ kind: "file", file })}
    />
  );
}

/** The three tabs of the agent's run, as on its page. */
function AgentTabs({
  agent: { id, spaceId },
  label,
  over,
  onOpen,
  onLeaveLine,
}: {
  agent: TreeRun;
  label: string;
  over: string | null;
  onOpen: OpenPage;
  /** The line read beside its Trace goes with it. */
  onLeaveLine: () => void;
}) {
  const tabs = useRunTabs();
  const [{ tab, filter }, setShown] = useState<{
    tab: RunPanelTab;
    filter?: TranscriptFilter | undefined;
  }>({ tab: "overview" });
  const select = (next: RunPanelTab, filter?: TranscriptFilter) => setShown({ tab: next, filter });
  // The run as its page reads it, which the live figures are written into.
  const { data: run, error } = useRun(id, { inSpace: spaceId });
  return (
    <Tabs
      value={tab}
      onValueChange={(next) => {
        if (over !== null) onLeaveLine();
        select(next as RunPanelTab);
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <TabsList
        variant="line"
        aria-label={label}
        className="mt-2 w-full shrink-0 justify-start border-b px-2"
      >
        {tabs.map(({ id: value, label: name }) => (
          <TabsTrigger
            key={value}
            value={value}
            className="desktop-pointer:h-9 h-11 px-2 py-0 focus-visible:ring-offset-0 focus-visible:ring-inset"
          >
            {name}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={tab} className="mt-0 min-h-0 flex-1 overflow-auto">
        {run ? (
          <ReadSpaceProvider spaceId={spaceId}>
            <AgentTab
              run={run}
              title={label}
              tab={tab}
              filter={filter}
              over={over}
              onSelectTab={select}
              onOpen={onOpen}
            />
          </ReadSpaceProvider>
        ) : error ? (
          <ErrorState error={error} compact />
        ) : (
          <RunTabSkeleton tab={tab} />
        )}
      </TabsContent>
    </Tabs>
  );
}

/** An agent of the conversation, of any level: what became of it, over the tabs of its run. */
export function ConversationAgentPage({
  id,
  nav,
  missing,
  onShowInThread,
  over,
  dispatch,
}: {
  id: string;
  nav: PanelNav;
  /** "See in the thread" found no line for it. */
  missing: boolean;
  onShowInThread: () => void;
  /** The line of its Trace whose page shows. */
  over: string | null;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { query, run } = useConversationAgent(id);
  const names = useConversationAgentNames();
  if (!run) {
    return (
      <PanelPage nav={nav}>
        {query.error ? <ErrorState error={query.error} compact /> : <AgentPageSkeleton />}
      </PanelPage>
    );
  }
  const title = runReference(names.agentName(run), run);
  // The thread draws the agents its own messages launched, not those of another agent.
  const inThread = run.origin_chat_session_id !== null;
  const open: OpenPage = (page) => dispatch({ type: "open-page", page, back: title });
  return (
    <PanelPage
      nav={nav}
      actions={
        <>
          {inThread ? <ShowInThreadAction onShowInThread={onShowInThread} /> : null}
          <AgentActions run={run} />
        </>
      }
    >
      <div className="flex h-full flex-col">
        <PanelPageTitle
          lead={<AgentTile run={run} names={names} className="size-10" />}
          title={title}
        >
          <AgentFacts
            run={run}
            name={title}
            opening={{ onOpen: ({ id: previous }) => open({ kind: "agent", id: previous }) }}
            onPage
            spaced={names.spanning}
          />
        </PanelPageTitle>
        {missing ? <NotInThreadNote label={t("context.agents.notInThread")} /> : null}
        <AgentTabs
          agent={run}
          label={title}
          over={over}
          onOpen={open}
          onLeaveLine={() => dispatch({ type: "back" })}
        />
      </div>
    </PanelPage>
  );
}

/** The page of line `id` of the Trace of agent `runId`, as on the page of its run. */
export function ConversationAgentLinePage({
  runId,
  nav,
  ...line
}: {
  runId: string;
  id: string;
  among: readonly string[] | undefined;
  nav: PanelNav;
  onTurn: (id: string) => void;
  onOpenFile: OpenFile;
}) {
  const { query, run } = useConversationAgent(runId);
  const { agentName } = useConversationAgentNames();
  if (!run) {
    const { error, refetch, isFetching } = query;
    const failure = error ? { error, retry: () => void refetch(), retrying: isFetching } : null;
    return <MissingLinePage nav={nav} waits failure={failure} />;
  }
  return <RunLinePage run={run} title={runReference(agentName(run), run)} nav={nav} {...line} />;
}
