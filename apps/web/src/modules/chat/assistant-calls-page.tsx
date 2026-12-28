// SPDX-License-Identifier: Apache-2.0

import { useId, useState, type Dispatch } from "react";
import type { TFunction } from "i18next";
import { ArrowRightIcon, WrenchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  ConversationToolCall,
  ConversationTools,
} from "@appstrate/module-chat/conversation-tools";
import { subjectIconSrc, type ShownCall } from "@appstrate/ui/transcript/tool-presentation";
import { ActivityTrigger } from "@appstrate/ui/transcript/activity-line";
import { CallLine, CallName } from "@appstrate/ui/transcript/call-step";
import { Button } from "@appstrate/ui/components/button";
import { IntegrationIcon } from "@appstrate/ui/components/integration-icon";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { EmptyState, ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { RowSpaceName } from "../../components/run-row";
import { formatDuration } from "../../lib/format-duration";
import { CallLineSkeleton } from "./call-line-skeleton";
import { PanelPage, PanelPageTitle, type PanelNav } from "../../components/side-panel/panel-page";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { PanelGroupHeading, PanelListToolbar } from "./panel-list-toolbar";
import { useConversationRunsSummary } from "./use-conversation-lists";
import {
  TOOL_STATUS_LABEL,
  actsInSeveralSpaces,
  filterCalls,
  useConversationTools,
  useToolLabel,
  type CallsFilter,
} from "./use-conversation-tools";

const NONE_KEPT: Record<CallsFilter, string> = {
  actions: "context.calls.noAction",
  all: "context.calls.empty",
  failures: "context.calls.noFailure",
};

/** « 312 appels en 84 tours, dont 4 en échec ». */
function describeCalls({ calls, turns }: ConversationTools, t: TFunction): string {
  const failed = calls.filter(({ status }) => status === "error").length;
  return t(failed > 0 ? "context.calls.totalFailed" : "context.calls.total", {
    count: calls.length,
    turns: t("context.calls.turns", { count: turns.length }),
    failed,
  });
}

/** The logo of the integration the call acted on, else the call's own icon. */
function CallIcon({ shown }: { shown: ShownCall }) {
  return shown.subject?.kind === "integration" ? (
    <IntegrationIcon src={subjectIconSrc(shown.subject)} className="size-4 rounded-sm" />
  ) : (
    <shown.Icon aria-hidden="true" />
  );
}

/** A call on the thread's own step line, the whole of which opens the call's page. */
function CallRow({
  call,
  shown,
  spanning,
  onOpen,
}: {
  call: ConversationToolCall;
  shown: ShownCall;
  /** The calls acted in several spaces: the line names its own. */
  spanning: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation("chat");
  const durationMs = call.item.response?.duration_ms;
  return (
    <div className="hover:bg-muted/50 relative isolate px-4 transition-colors">
      <CallLine
        lead={<CallIcon shown={shown} />}
        control={
          <ActivityTrigger
            className="text-foreground flex-1 justify-start after:absolute after:inset-0"
            onClick={onOpen}
          >
            <CallName
              label={shown.label}
              idText={shown.idText}
              running={call.status === "running"}
            />
          </ActivityTrigger>
        }
        trailing={
          <>
            {spanning ? <RowSpaceName spaceId={call.spaceId} /> : null}
            {durationMs === undefined ? null : (
              <span className="shrink-0 text-xs tabular-nums">{formatDuration(durationMs)}</span>
            )}
          </>
        }
        failure={call.status === "error" ? { label: t(TOOL_STATUS_LABEL.error) } : undefined}
      />
    </div>
  );
}

/** The list on its way: its toolbar's search and filters, a turn's heading, its lines. */
function CallsSkeleton() {
  return (
    <Waiting className="px-4">
      <div className="desktop-pointer:h-22 desktop-pointer:gap-2 flex h-27 flex-col justify-center gap-1">
        <Skeleton className="desktop-pointer:h-8 h-11 w-full rounded-md" />
        <Skeleton className="desktop-pointer:h-7 h-11 w-48 rounded-full" />
      </div>
      <SkeletonLine className="mt-3 mb-1 w-40 text-xs" />
      {["w-32", "w-40", "w-28"].map((width) => (
        <CallLineSkeleton key={width} width={width} />
      ))}
    </Waiting>
  );
}

function CallsList({
  tools: { calls, turns },
  active,
  onOpen,
}: {
  tools: ConversationTools;
  active: boolean;
  onOpen: (callId: string) => void;
}) {
  const { t } = useTranslation("chat");
  const listId = useId();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<CallsFilter>("actions");
  const show = useToolLabel(active);
  const shown = filterCalls(turns, { filter, search }, show);
  const spanning = actsInSeveralSpaces(calls);

  return (
    <div className="pb-2">
      <PanelListToolbar<CallsFilter>
        search={search}
        onSearchChange={setSearch}
        searchLabel={t("context.calls.search")}
        filter={filter}
        onFilterChange={setFilter}
        filters={[
          { value: "actions", label: t("context.calls.filter.actions") },
          { value: "all", label: t("context.calls.filter.all") },
          { value: "failures", label: t("context.calls.filter.failures") },
        ]}
      />
      {shown.length === 0 ? (
        <EmptyState
          message={t(search.trim() ? "context.calls.noMatch" : NONE_KEPT[filter])}
          icon={WrenchIcon}
          compact
        />
      ) : (
        shown.map(({ number, asked, calls: turnCalls }) => (
          <section key={number} aria-labelledby={`${listId}-${number}`}>
            <PanelGroupHeading id={`${listId}-${number}`}>
              {[t("context.calls.turn", { turn: number }), asked].filter(Boolean).join(" · ")}
            </PanelGroupHeading>
            {turnCalls.map(({ call, shown: line }) => (
              <CallRow
                key={call.item.callId}
                call={call}
                shown={line}
                spanning={spanning}
                onOpen={() => onOpen(call.item.callId)}
              />
            ))}
          </section>
        ))
      )}
    </div>
  );
}

/** What the agents called themselves, as one line leading to them; none without an agent. */
function AgentsCallsLine({
  conversationId,
  active,
  onShowAgents,
}: {
  conversationId: string;
  active: boolean;
  onShowAgents: () => void;
}) {
  const { t } = useTranslation("chat");
  const { data: sum } = useConversationRunsSummary(conversationId, active);
  if (!sum || sum.total === 0) return null;
  const agents = t("context.agents.count", { count: sum.total });
  return (
    <div className="text-muted-foreground flex min-h-11 flex-wrap items-center gap-x-2 border-t px-4 py-1 text-xs">
      <span>
        {/* The sum is not read again at each call of an agent in flight. */}
        {sum.tool_call_count === null || sum.active > 0
          ? t("context.calls.byAgentsUncounted", { agents })
          : t("context.calls.byAgents", { count: sum.tool_call_count, agents })}
      </span>
      <Button
        variant="link"
        size="sm"
        className="desktop-pointer:h-7 h-11 px-0 text-xs"
        onClick={onShowAgents}
      >
        {t("context.calls.seeAgents")}
        <ArrowRightIcon />
      </Button>
    </div>
  );
}

/**
 * The assistant's own calls by turn, the latest first, its lookups left out until asked for, then a
 * line on the calls its agents made. The conversation holds them all: search and filters are local.
 */
export function AssistantCallsPage({
  conversationId,
  active,
  nav,
  dispatch,
}: {
  conversationId: string | null;
  active: boolean;
  nav: PanelNav;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const { tools, error } = useConversationTools(conversationId, active);
  const title = t("context.calls.title");
  return (
    <PanelPage nav={nav}>
      <PanelPageTitle title={title}>
        {conversationId !== null && tools === undefined && !error ? (
          <SkeletonLine className="w-48" />
        ) : null}
        {tools && tools.calls.length > 0 ? describeCalls(tools, t) : null}
      </PanelPageTitle>
      {conversationId === null ? (
        <EmptyState message={t("context.unsaved")} icon={WrenchIcon} compact />
      ) : error || tools === null ? (
        <ErrorState error={error ?? undefined} compact />
      ) : tools === undefined ? (
        // Not read yet, or held while the panel is closed.
        <CallsSkeleton />
      ) : tools.calls.length === 0 ? (
        <EmptyState message={t("context.calls.empty")} icon={WrenchIcon} compact />
      ) : (
        <CallsList
          tools={tools}
          active={active}
          onOpen={(id) => dispatch({ type: "open-page", page: { kind: "call", id }, back: title })}
        />
      )}
      {conversationId !== null && tools ? (
        <AgentsCallsLine
          conversationId={conversationId}
          active={active}
          onShowAgents={() => dispatch({ type: "select-tab", tab: "agents" })}
        />
      ) : null}
    </PanelPage>
  );
}
