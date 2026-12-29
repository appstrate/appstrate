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
import { AgentFacts, AgentTile } from "../../components/agent-line";
import { RunTabSkeleton, TextSkeleton, Waiting } from "../../components/loading-skeletons";
import { ErrorState } from "../../components/page-states";
import { RunLinePage } from "../../components/run-detail/line-page";
import { useRunTabs } from "../../components/run-detail/use-run-panel";
import { RunTab } from "../../components/run-detail/run-tab";
import type { LeftLine } from "../../components/run-detail/trace-view";
import { useRunView } from "../../components/run-detail/use-run-view";
import { PanelPage, PanelPageTitle, type PanelNav } from "../../components/side-panel/panel-page";
import { SkeletonLine } from "../../components/skeleton-line";
import { ReadSpaceProvider } from "../../hooks/read-space";
import { useCancelRun } from "../../hooks/use-mutations";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useRunPageHref } from "../../hooks/use-run-page-href";
import { useRefreshOnPublishedFiles, useRunTranscriptIn } from "../../hooks/use-run-transcript";
import type { TreeRun } from "../../hooks/use-run-tree";
import { useRun } from "../../hooks/use-runs";
import type { RunPanelTab } from "../../lib/run-panel";
import type { TraceOpening } from "../../lib/run-trace";
import { runReference } from "../../lib/run-title";
import type { ConversationSidebarAction, PanelPage as Page } from "./conversation-sidebar-state";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import { useConversationAgent, useConversationAgentNames } from "./use-conversation-lists";
import { useConversationMessages } from "./use-conversation-messages";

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
  const [tab] = useRunTabs();
  return (
    <>
      <Waiting className="flex items-start gap-3 px-4 pt-4 pb-14">
        <Skeleton className="size-10 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <SkeletonLine className="w-2/3 text-base" />
          <SkeletonLine className="w-1/2 text-xs" />
        </div>
      </Waiting>
      <RunTabSkeleton tab={tab!.id} />
    </>
  );
}

/** What `tab` holds of the agent, read in its own space: the page's of the run. */
function AgentTab({
  run,
  tab,
  opening,
  left,
  onSelectTab,
  onOpen,
}: {
  run: EnrichedRun;
  tab: RunPanelTab;
  opening: TraceOpening;
  left: LeftLine;
  onSelectTab: (tab: RunPanelTab, opening?: TraceOpening) => void;
  onOpen: (page: Page) => void;
}) {
  const view = useRunView(run, { memories: true });
  const [turns, setTurns] = useState(false);
  useRefreshOnPublishedFiles(view.transcript, run.id, run.spaceId);
  const openLine = (id: string, among?: string[]) =>
    onOpen({ kind: "line", runId: run.id, id, among });
  return (
    <RunTab
      tab={tab}
      view={view}
      turnsDetail={{ open: turns, onOpen: () => setTurns(true), onClose: () => setTurns(false) }}
      trace={{ key: run.id, opening, left }}
      onSelectTab={(next, filter) => onSelectTab(next, { filter })}
      onOpenLine={openLine}
      onOpenOutput={openLine}
      onOpenRun={({ id }) => onOpen({ kind: "agent", id })}
      onOpenFile={(file) => onOpen({ kind: "file", file })}
    />
  );
}

/** The three tabs of the agent's run, as on its page. */
function AgentTabs({
  agent: { id, spaceId },
  label,
  left,
  onOpen,
}: {
  agent: TreeRun;
  label: string;
  left: LeftLine;
  onOpen: (page: Page) => void;
}) {
  const tabs = useRunTabs();
  const [{ tab, opening }, setShown] = useState<{ tab: RunPanelTab; opening: TraceOpening }>({
    tab: "overview",
    opening: {},
  });
  // The run as its page reads it, which the live figures are written into.
  const { data: run, error } = useRun(id, { inSpace: spaceId });
  return (
    <Tabs
      value={tab}
      onValueChange={(next) => setShown({ tab: next as RunPanelTab, opening: {} })}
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
              tab={tab}
              opening={opening}
              left={left}
              onSelectTab={(next, opened = {}) => setShown({ tab: next, opening: opened })}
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
  conversationId,
  id,
  nav,
  missing,
  onShowInThread,
  left,
  dispatch,
}: {
  conversationId: string | null;
  id: string;
  nav: PanelNav;
  /** "See in the thread" found no line for it. */
  missing: boolean;
  onShowInThread: () => void;
  /** Of its Trace. */
  left: LeftLine;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { query, run } = useConversationAgent(id);
  const names = useConversationAgentNames();
  const { messages } = useConversationMessages(conversationId);
  if (!run) {
    return (
      <PanelPage nav={nav}>
        {query.error ? <ErrorState error={query.error} compact /> : <AgentPageSkeleton />}
      </PanelPage>
    );
  }
  const title = runReference(names.agentName(run), run);
  // The thread draws the agents its own messages launched, not those of another agent.
  const parent = run.origin_run_id;
  const inThread =
    parent === null ||
    messages?.some((message) => message.role === "assistant" && message.turnId === parent);
  const open = (page: Page) => dispatch({ type: "open-page", page, back: title });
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
        <AgentTabs agent={run} label={title} left={left} onOpen={open} />
      </div>
    </PanelPage>
  );
}

function AgentLinePage({
  run,
  ...line
}: Pick<Parameters<typeof RunLinePage>[0], "nav" | "title" | "id" | "turn"> & { run: TreeRun }) {
  return <RunLinePage run={run} transcript={useRunTranscriptIn(run)} {...line} />;
}

/** The page of line `id` of the Trace of agent `runId`, as on the page of its run. */
export function ConversationAgentLinePage({
  runId,
  id,
  among,
  nav,
  onTurn,
}: {
  runId: string;
  id: string;
  among: readonly string[] | undefined;
  nav: PanelNav;
  onTurn: (id: string) => void;
}) {
  const { query, run } = useConversationAgent(runId);
  const { agentName } = useConversationAgentNames();
  if (!run) {
    return (
      <PanelPage nav={nav}>
        <div className="p-4">
          {query.error ? <ErrorState error={query.error} compact /> : <TextSkeleton lines={3} />}
        </div>
      </PanelPage>
    );
  }
  return (
    <AgentLinePage
      run={run}
      title={runReference(agentName(run), run)}
      nav={nav}
      id={id}
      turn={{ among, onTurn }}
    />
  );
}
