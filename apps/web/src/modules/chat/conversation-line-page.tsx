// SPDX-License-Identifier: Apache-2.0

import { SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import { TextSkeleton } from "../../components/loading-skeletons";
import { EmptyState, ErrorState } from "../../components/page-states";
import { LinePage } from "../../components/run-detail/line-page";
import { PanelPage, PanelPageSection, type PanelNav } from "../../components/side-panel/panel-page";
import { useTraceLink } from "../../hooks/use-run-page-href";
import { useOwnPersonalSpaceId, useSpaceLabelOf } from "../../hooks/use-spaces";
import { formatDateField } from "../../lib/format-date";
import { callIds } from "../../lib/run-trace";
import { AgentLineOf } from "./conversation-agents-tab";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import { useConversationReplies } from "./use-conversation-messages";

/** The page of line `id` of the conversation's own Trace: a run's, placed by its reply. */
export function ConversationLinePage({
  conversationId,
  id,
  among,
  nav,
  missing,
  onShowInThread,
  onTurn,
  onOpenAgent,
}: {
  conversationId: string | null;
  id: string;
  /** The calls it leads to; all of the conversation's by default. */
  among: readonly string[] | undefined;
  nav: PanelNav;
  /** "See in the thread" found no line for it. */
  missing: boolean;
  onShowInThread: (item: ThreadItem) => void;
  onTurn: (id: string) => void;
  onOpenAgent: (runId: string) => void;
}) {
  const { t } = useTranslation("chat");
  const { replies, runs, spanning, error } = useConversationReplies(conversationId);
  const traceLink = useTraceLink();
  const spaceLabelOf = useSpaceLabelOf();
  const own = useOwnPersonalSpaceId();

  const reply = replies?.find(({ items }) => items.some((item) => item.id === id));
  const item = reply?.items.find((each) => each.id === id);
  const run = reply?.runId ? runs.get(reply.runId) : undefined;
  if (!item || !reply?.runId) {
    const waits = item !== undefined || (replies === undefined && conversationId !== null);
    return (
      <PanelPage nav={nav}>
        <div className="p-4">
          {error ? (
            <ErrorState error={error} compact />
          ) : waits ? (
            <TextSkeleton lines={3} />
          ) : (
            <EmptyState message={t("context.trace.unknown")} icon={SearchX} compact />
          )}
        </div>
      </PanelPage>
    );
  }
  const call = item.kind === "tool" ? item : undefined;
  const launched = call && runCallOf(call)?.runId;
  return (
    <LinePage
      nav={nav}
      item={item}
      // The assistant answers in its person's space, known before the run is read.
      run={{ id: reply.runId, spaceId: run?.spaceId ?? own.spaceId }}
      facts={[
        t("context.trace.reply", { number: reply.number }),
        run?.started_at && formatDateField(run.started_at),
        spanning && call ? spaceLabelOf(callSpaceOf(call)) : null,
      ]}
      actions={
        call && (
          <ShowInThreadAction
            onShowInThread={() => onShowInThread({ kind: "call", id: call.callId })}
          />
        )
      }
      turn={{ among: among ?? callIds(replies!.flatMap(({ items }) => items)), onTurn }}
      entry={reply.entries.find((entry) => entry.id === item.entryId)}
      link={run && traceLink(run, item)}
    >
      {missing ? <NotInThreadNote label={t("context.trace.notInThread")} /> : null}
      {launched ? (
        <div className="pt-4">
          <PanelPageSection title={t("context.trace.agent")}>
            <AgentLineOf runId={launched} onOpen={(agent) => onOpenAgent(agent.id)} />
          </PanelPageSection>
        </div>
      ) : null}
    </LinePage>
  );
}
