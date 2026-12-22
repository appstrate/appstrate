// SPDX-License-Identifier: Apache-2.0

import { useId, type RefObject } from "react";
import { ArrowRightIcon, WrenchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ConversationToolCall } from "@appstrate/module-chat/conversation-tools";
import { activityCounts } from "@appstrate/ui/transcript/rows";
import { subjectIconSrc, type ShownCall } from "@appstrate/ui/transcript/tool-presentation";
import { ToolCallDetail } from "@appstrate/ui/transcript/tool-response-detail";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { CallStep } from "@appstrate/ui/transcript/call-step";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { IntegrationIcon } from "@appstrate/ui/components/integration-icon";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Switch } from "@appstrate/ui/components/switch";
import { EmptyState, ErrorState } from "../../components/page-states";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { RowSpaceName } from "../../components/run-row";
import { describeAgentsCount } from "../../lib/conversation-agents";
import { formatDuration } from "../../lib/format-duration";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import {
  TOOL_STATUS_LABEL,
  actsInSeveralSpaces,
  useConversationTools,
  useToolLabel,
} from "./use-conversation-tools";
import { useConversationRuns } from "./use-conversation-lists";
import { useChatTranslate } from "./use-chat-runtime";
import { ShowInThreadAction } from "./show-in-thread-action";
import { useFocusAtOpening, useOpenItem } from "./use-open-item";

/** What the list below is: the agents' own calls are theirs. */
const TITLE_CLASS = "flex min-h-10 items-center border-b px-4 text-sm font-medium";

/** The line holding the lookups' switch: the whole line is its label, a 40 px target. */
const SWITCH_LINE_CLASS = "flex min-h-10 items-center justify-between gap-3 border-b px-4";

const TURN_HEAD_CLASS =
  "text-muted-foreground bg-muted/40 flex items-center gap-2 border-b px-4 py-1.5 text-xs font-medium";

/** A turn's step lines, under its heading. */
const TURN_CALLS_CLASS = "border-b px-4 py-1 last:border-b-0";

/**
 * The call's icon: the logo of the integration it acted on, as its thread line draws it, else its icon
 * (`showCall`) in its line's muted tone. An agent's tile is not drawn: it reads the chat host,
 * which the panel is rendered outside of.
 */
export function ToolCallIcon({ shown }: { shown: ShownCall }) {
  if (shown.subject?.kind === "integration") {
    return <IntegrationIcon src={subjectIconSrc(shown.subject)} className="size-4 rounded-sm" />;
  }
  const { Icon } = shown;
  return <Icon aria-hidden="true" className="size-4" />;
}

/** One call on the thread's step line (`CallStep`): its detail opens under it, led by "See in the thread". */
function ToolCallStep({
  call,
  shown,
  spanning,
  open,
  focusAtOpening,
  missing,
  onOpenChange,
  onShowInThread,
}: {
  call: ConversationToolCall;
  shown: ShownCall;
  /** The calls acted in several spaces: the line names its own. */
  spanning: boolean;
  open: boolean;
  focusAtOpening: RefObject<Element | null>;
  missing: boolean;
  onOpenChange: (open: boolean) => void;
  onShowInThread: () => void;
}) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const openItem = useOpenItem(open, focusAtOpening);
  const durationMs = call.item.response?.duration_ms;
  return (
    <CallStep
      {...openItem}
      lead={<ToolCallIcon shown={shown} />}
      label={shown.label}
      idText={shown.idText}
      running={call.status === "running"}
      trailing={
        <>
          {spanning ? <RowSpaceName spaceId={call.spaceId} /> : null}
          {durationMs === undefined ? null : (
            <span className="shrink-0 text-xs tabular-nums">{formatDuration(durationMs)}</span>
          )}
        </>
      }
      failure={call.status === "error" ? { label: t(TOOL_STATUS_LABEL[call.status]) } : undefined}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ShowInThreadAction
        className="mb-3"
        missing={missing}
        missedLabel={t("context.tools.notInThread")}
        onShowInThread={onShowInThread}
      />
      <TranscriptTextContext value={words}>
        <ToolCallDetail item={call.item} />
      </TranscriptTextContext>
    </CallStep>
  );
}

/** A step line on its way: its icon's square and its label's bar. */
export function CallLineSkeleton({ width }: { width: string }) {
  return (
    <div className="desktop-pointer:h-8 flex h-10 items-center gap-2">
      <Skeleton className="size-4 shrink-0 rounded-sm" />
      <SkeletonLine className={cn("text-sm", width)} />
    </div>
  );
}

/**
 * The Tools tab while its calls are read: the title, a turn's heading, its step lines. No lookups' switch:
 * the list draws it only when the calls hold a lookup.
 */
function ToolsListSkeleton() {
  return (
    <Waiting>
      <div className={TITLE_CLASS}>
        <SkeletonLine className="w-36" />
      </div>
      <div className={TURN_HEAD_CLASS}>
        <SkeletonLine className="w-12" />
      </div>
      <div className={TURN_CALLS_CLASS}>
        {["w-32", "w-40", "w-28"].map((width) => (
          <CallLineSkeleton key={width} width={width} />
        ))}
      </div>
    </Waiting>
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
  const { sum } = useConversationRuns(conversationId, active);
  if (sum.agents === 0) return null;
  const agents = describeAgentsCount(sum, t);
  return (
    <div className="text-muted-foreground flex min-h-10 flex-wrap items-center gap-x-2 border-t px-4 py-1 text-xs">
      <span>
        {/* The rows of agents in flight are not read again at each of their calls. */}
        {sum.toolCalls === null || sum.active > 0
          ? t("context.tools.callsUncounted", { agents })
          : t("context.tools.calls", { count: sum.toolCalls, agents })}
      </span>
      <Button
        variant="link"
        size="sm"
        className="desktop-pointer:h-7 h-10 px-0 text-xs"
        onClick={onShowAgents}
      >
        {t("context.tools.seeAgents")}
        <ArrowRightIcon />
      </Button>
    </div>
  );
}

/**
 * The assistant's own calls by turn, each heading counting its turn's calls as the thread's group
 * does, its lookups behind a switch the panel keeps, then a line on the calls its agents made. A call is a step line holding its detail;
 * the one the panel holds open (`openToolCallId`, from the thread too) is listed even when it is a
 * hidden lookup.
 */
export function ConversationToolsList({
  conversationId,
  active,
  showLookups,
  onShowLookupsChange,
  openToolCallId,
  missing,
  onOpenChange,
  onShowInThread,
  onShowAgents,
}: {
  conversationId: string | null;
  active: boolean;
  showLookups: boolean;
  onShowLookupsChange: (show: boolean) => void;
  openToolCallId: string | null;
  /** "See in the thread" found no line for the open call. */
  missing: boolean;
  onOpenChange: (call: ConversationToolCall, open: boolean) => void;
  onShowInThread: (call: ConversationToolCall) => void;
  onShowAgents: () => void;
}) {
  const { t } = useTranslation("chat");
  const chatT = useChatTranslate();
  const switchId = useId();
  const { tools, error } = useConversationTools(conversationId, active);
  const show = useToolLabel();
  const focusAtOpening = useFocusAtOpening(openToolCallId);

  if (!conversationId) {
    return <EmptyState message={t("context.unsaved")} icon={WrenchIcon} compact />;
  }
  if (error) return <ErrorState error={error} compact />;
  // Not read yet, or held while the panel is closed.
  if (tools === undefined) return <ToolsListSkeleton />;
  // The server holds no such conversation.
  if (tools === null) return <ErrorState compact />;
  if (tools.calls.length === 0) {
    return <EmptyState message={t("context.tools.empty")} icon={WrenchIcon} compact />;
  }

  const lookups = tools.calls.filter((call) => call.lookup).length;
  const shown = showLookups
    ? tools.calls
    : tools.calls.filter((call) => !call.lookup || call.item.callId === openToolCallId);
  const spanning = actsInSeveralSpaces(shown);
  const turns = [...new Set(shown.map((call) => call.turn))];

  return (
    <div>
      <h3 className={TITLE_CLASS}>{t("context.tools.title")}</h3>
      {lookups > 0 ? (
        <div className={SWITCH_LINE_CLASS}>
          {/* The whole line is the switch's label: a 40 px target, the switch itself is smaller. */}
          <label
            htmlFor={switchId}
            className="text-muted-foreground flex min-h-10 flex-1 items-center text-xs"
          >
            {t("context.tools.showLookups", { count: lookups })}
          </label>
          <Switch id={switchId} checked={showLookups} onCheckedChange={onShowLookupsChange} />
        </div>
      ) : null}
      {shown.length === 0 ? (
        <EmptyState message={t("context.tools.noAction")} icon={WrenchIcon} compact />
      ) : (
        turns.map((turn) => {
          const turnCalls = tools.calls.filter((call) => call.turn === turn);
          const turnLookups = turnCalls.filter((call) => call.lookup).length;
          return (
            <section key={turn} aria-labelledby={`${switchId}-turn-${turn}`}>
              <h4 id={`${switchId}-turn-${turn}`} className={TURN_HEAD_CLASS}>
                <span className="shrink-0">{t("context.tools.turn", { turn })}</span>
                <span className="ml-auto min-w-0 truncate font-normal">
                  {activityCounts(chatT, {
                    lookups: turnLookups,
                    actions: turnCalls.length - turnLookups,
                  })}
                </span>
              </h4>
              <div className={TURN_CALLS_CLASS}>
                {shown
                  .filter((call) => call.turn === turn)
                  .map((call) => {
                    const open = call.item.callId === openToolCallId;
                    return (
                      <ToolCallStep
                        key={call.item.callId}
                        call={call}
                        shown={show(call)}
                        spanning={spanning}
                        open={open}
                        focusAtOpening={focusAtOpening}
                        missing={open && missing}
                        onOpenChange={(next) => onOpenChange(call, next)}
                        onShowInThread={() => onShowInThread(call)}
                      />
                    );
                  })}
              </div>
            </section>
          );
        })
      )}
      <AgentsCallsLine
        conversationId={conversationId}
        active={active}
        onShowAgents={onShowAgents}
      />
    </div>
  );
}
