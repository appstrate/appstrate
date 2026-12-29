// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { TracedReply } from "@appstrate/module-chat/conversation-trace";
import type { ThreadItem } from "@appstrate/module-chat/ui";
import { callSpaceOf } from "@appstrate/ui/transcript/call-outcome";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import { LinePage, MissingLinePage } from "../../components/run-detail/line-page";
import type { PanelNav } from "../../components/side-panel/panel-page";
import { PanelSection } from "../../components/side-panel/panel-section";
import { useTraceLink } from "../../hooks/use-run-page-href";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useOwnPersonalSpaceId, useSpaceLabelOf } from "../../hooks/use-spaces";
import { formatDateField } from "../../lib/format-date";
import { lineIds, lineTitle } from "../../lib/run-trace";
import { AgentLineOf } from "./conversation-agents-tab";
import { NotInThreadNote, ShowInThreadAction } from "./show-in-thread-action";
import { useConversationReplies } from "./use-conversation-messages";

interface ConversationLineProps {
  id: string;
  /** The lines it leads to; all of the conversation's by default. */
  among: readonly string[] | undefined;
  /** None beside the Trace. */
  nav: PanelNav | null;
  /** "See in the thread" found no line for it. */
  missing: boolean;
  onShowInThread: (item: ThreadItem) => void;
  onTurn: (id: string) => void;
  /** Over this page, whose title is `back`. */
  onOpenAgent: (runId: string, back: string) => void;
}

/** Line `id` of the conversation's own Trace, of its `replies`: a run's, placed by its reply. */
export function ConversationLine({
  replies,
  runs,
  spanning,
  id,
  among,
  nav,
  missing,
  onShowInThread,
  onTurn,
  onOpenAgent,
}: ConversationLineProps & {
  replies: readonly TracedReply[];
} & Pick<ReturnType<typeof useConversationReplies>, "runs" | "spanning">) {
  const { t } = useTranslation("chat");
  const words = useTranscriptWords();
  const traceLink = useTraceLink();
  const spaceLabelOf = useSpaceLabelOf();
  const own = useOwnPersonalSpaceId();

  const reply = replies.find(({ items }) => items.some((item) => item.id === id));
  const item = reply?.items.find((each) => each.id === id);
  const run = reply?.runId ? runs.get(reply.runId) : undefined;
  if (!item || !reply?.runId) {
    return <MissingLinePage nav={nav} waits={item !== undefined} failure={null} />;
  }
  const call = item.kind === "tool" ? item : undefined;
  const launched = call && runCallOf(call)?.runId;
  return (
    <LinePage
      nav={nav}
      item={item}
      // The assistant answers in its person's space, known before the run is read.
      run={{ id: reply.runId, spaceId: run?.spaceId ?? own.spaceId }}
      items={reply.items}
      facts={[
        t("context.trace.reply", { number: reply.number }),
        run?.started_at && formatDateField(run.started_at),
        spanning && call ? spaceLabelOf(callSpaceOf(call)) : null,
      ]}
      actions={
        call && (
          <ShowInThreadAction
            onShowInThread={() => onShowInThread({ kind: "call", id: call.id })}
          />
        )
      }
      turn={{ among: among ?? lineIds(replies.flatMap(({ items }) => items)), onTurn }}
      entry={reply.entries.find((entry) => entry.id === item.entryId)}
      link={run && traceLink(run, item)}
    >
      {missing ? <NotInThreadNote label={t("context.trace.notInThread")} /> : null}
      {launched ? (
        <PanelSection title={t("context.trace.agent")} quiet flush>
          <AgentLineOf
            runId={launched}
            onOpen={(agent) => onOpenAgent(agent.id, lineTitle(call, words.t))}
          />
        </PanelSection>
      ) : null}
    </LinePage>
  );
}

/** The page of {@link ConversationLine}, over the Trace, once the conversation is read. */
export function ConversationLinePage({
  conversationId,
  ...line
}: ConversationLineProps & { conversationId: string | null }) {
  const { replies, runs, spanning, failure } = useConversationReplies(conversationId);
  if (replies) {
    return <ConversationLine {...line} replies={replies} runs={runs} spanning={spanning} />;
  }
  const waits = replies === undefined && conversationId !== null;
  return <MissingLinePage nav={line.nav} waits={waits} failure={failure} />;
}
