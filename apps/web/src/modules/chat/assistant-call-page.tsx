// SPDX-License-Identifier: Apache-2.0

import type { Dispatch } from "react";
import { ExternalLinkIcon, WrenchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { ConversationToolCall } from "@appstrate/module-chat/conversation-tools";
import { cn } from "@appstrate/ui/cn";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import { ToolCallDetail } from "@appstrate/ui/transcript/tool-response-detail";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { EmptyState, ErrorState } from "../../components/page-states";
import { TextSkeleton } from "../../components/loading-skeletons";
import { IN_PLACE, useTraceLink } from "../../hooks/use-run-page-href";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { formatDuration } from "../../lib/format-duration";
import { AgentLineOf } from "./conversation-agents-tab";
import {
  PANEL_TEXT_CLASS,
  PanelPage,
  PanelPageSection,
  PanelPageTitle,
  type PanelNav,
} from "../../components/side-panel/panel-page";
import type { ConversationSidebarAction } from "./conversation-sidebar-state";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import { useConversationAgent } from "./use-conversation-lists";
import { TOOL_STATUS_LABEL, useConversationTools, useToolLabel } from "./use-conversation-tools";

/** « Tour 82 · 16 s », then how the call stands when it is not answered well. */
function CallFacts({ call: { turn, item, status } }: { call: ConversationToolCall }) {
  const { t } = useTranslation("chat");
  const durationMs = item.response?.duration_ms;
  return (
    <>
      {[
        t("context.calls.turn", { turn }),
        durationMs === undefined ? null : formatDuration(durationMs),
      ]
        .filter(Boolean)
        .join(" · ")}
      {status === "success" ? null : (
        <>
          {" · "}
          <span className={status === "error" ? "text-destructive" : undefined}>
            {t(TOOL_STATUS_LABEL[status])}
          </span>
        </>
      )}
    </>
  );
}

/** The call's line in the Trace of run `runId`, which made it: none once its agent is deleted. */
function ViewInTraceAction({ runId, item }: { runId: string; item: ConversationToolCall["item"] }) {
  const { t } = useTranslation("agents");
  const { run } = useConversationAgent(runId);
  const lineOf = useTraceLink();
  const href = run && lineOf(run, item);
  if (!href) return null;
  return (
    <ArtifactAction
      icon={ExternalLinkIcon}
      label={t("run.viewInTrace")}
      render={<Link to={href} state={IN_PLACE} />}
    />
  );
}

/** One of the assistant's calls: what it launched, what it was given, what it answered. */
export function AssistantCallPage({
  conversationId,
  callId,
  nav,
  missing,
  onShowInThread,
  dispatch,
}: {
  conversationId: string | null;
  callId: string;
  nav: PanelNav;
  /** "See in the thread" found no line for this call. */
  missing: boolean;
  onShowInThread: () => void;
  dispatch: Dispatch<ConversationSidebarAction>;
}) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const show = useToolLabel();
  const { tools, error } = useConversationTools(conversationId);
  const call = tools?.calls.find(({ item }) => item.callId === callId);

  if (!call) {
    return (
      <PanelPage nav={nav}>
        {error ? (
          <ErrorState error={error} compact />
        ) : tools === undefined && conversationId !== null ? (
          <div className={cn(PANEL_TEXT_CLASS, "px-4 pt-4")}>
            <TextSkeleton lines={3} />
          </div>
        ) : (
          <EmptyState message={t("context.calls.unknown")} icon={WrenchIcon} compact />
        )}
      </PanelPage>
    );
  }

  const { label, idText } = show(call);
  const runId = runCallOf(call.item)?.runId;
  const title = [label, idText].filter(Boolean).join(" · ");
  return (
    <PanelPage
      nav={nav}
      actions={
        <>
          <ShowInThreadAction onShowInThread={onShowInThread} />
          {call.runId && <ViewInTraceAction runId={call.runId} item={call.item} />}
        </>
      }
    >
      {missing ? <NotInThreadNote label={t("context.calls.notInThread")} /> : null}
      <PanelPageTitle title={title}>
        <CallFacts call={call} />
      </PanelPageTitle>
      <div className="flex flex-col gap-4 py-4">
        {runId ? (
          <PanelPageSection title={t("context.calls.agent")}>
            <AgentLineOf
              runId={runId}
              onOpen={({ id }) =>
                dispatch({ type: "open-page", page: { kind: "agent", id }, back: title })
              }
            />
          </PanelPageSection>
        ) : null}
        <div className={cn(PANEL_TEXT_CLASS, "px-4")}>
          <TranscriptTextContext value={words}>
            <ToolCallDetail item={call.item} />
          </TranscriptTextContext>
        </div>
      </div>
    </PanelPage>
  );
}
