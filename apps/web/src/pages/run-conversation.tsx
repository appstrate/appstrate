// SPDX-License-Identifier: Apache-2.0

import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useParams, useSearchParams } from "react-router";
import { NestedRunHostContext } from "@appstrate/ui/transcript/nested-run-host";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { ApiError } from "../api/errors";
import { DetailBar } from "../components/detail-bar";
import { ConversationThread, RunConversationSkeleton } from "../components/loading-skeletons";
import { PackageIcon } from "../components/package-icon";
import { lineCost } from "../components/run-cost";
import { ConversationMessage } from "../components/run-conversation/conversation-message";
import { SpendReadout } from "../components/run-total-cost";
import { SkeletonLine } from "../components/skeleton-line";
import { UnreadableDetail } from "../components/unreadable-detail";
import { ReadSpaceProvider } from "../hooks/read-space";
import { useRunAgentIdentity } from "../hooks/use-run-agent-identity";
import { useRunAgentName } from "../hooks/use-run-agent-name";
import { useRunConversations, type MessageRun } from "../hooks/use-run-conversation";
import { useReadShownRun } from "../hooks/use-run-reads";
import { useNestedRunHost, useTranscriptWords } from "../hooks/use-run-transcript";
import { useRun } from "../hooks/use-runs";
import { useAllSpaces, useCurrentSpaceId, useStudioPath } from "../hooks/use-scope";
import { useThreadScroll } from "../hooks/use-thread-scroll";
import { MESSAGE_PARAM } from "../lib/addresses";
import { conversationThread } from "../lib/conversation-thread";
import { isQueryInFlight } from "../lib/query-state";

/**
 * A run conversation, read-only: its messages drawn as the chat draws an exchange. It is held in one
 * space, its messages': the page reads in it, and the run that opened it is never looked up.
 */
export function RunConversationPage() {
  const { conversationId = "" } = useParams<{ conversationId: string }>();
  const query = useRunConversations([conversationId])[0]!;
  const across = useAllSpaces();
  const spaceId = useCurrentSpaceId();
  if (isQueryInFlight(query)) return <RunConversationSkeleton />;
  const messages = (query.data ?? []).filter((row) => across || row.spaceId === spaceId);
  if (messages.length === 0) {
    const missing = new ApiError("not_found", "", 404);
    return <UnreadableDetail kind="run" id={conversationId} error={query.error ?? missing} />;
  }
  return (
    <ReadSpaceProvider spaceId={messages[0]!.spaceId}>
      <Conversation key={conversationId} messages={messages} />
    </ReadSpaceProvider>
  );
}

function Conversation({ messages }: { messages: readonly MessageRun[] }) {
  const { t } = useTranslation("agents");
  const studio = useStudioPath();
  const [search, setSearch] = useSearchParams();
  const named = search.get(MESSAGE_PARAM);

  // The last message shown, kept as long as the address does not change: what continues it is
  // added, and a message continuing an earlier one moves nothing.
  const [shown, setShown] = useState({ named, leaf: named });
  const turns = conversationThread(messages, shown.named === named ? shown.leaf : named);
  const leaf = turns[turns.length - 1]!.message.id;
  if (shown.named !== named || shown.leaf !== leaf) setShown({ named, leaf });

  const threadRef = useRef<HTMLDivElement>(null);
  const holdPlace = useThreadScroll(threadRef, named);
  const choose = (from: string, to: string) => {
    holdPlace(from, to);
    setSearch(
      (current) => {
        const next = new URLSearchParams(current);
        next.set(MESSAGE_PARAM, to);
        return next;
      },
      { replace: true },
    );
  };

  const finished = turns.filter(({ message }) => isTerminalRunStatus(message.status));
  useReadShownRun(useRun(finished[finished.length - 1]?.message.id).data);

  const latest = messages[0]!;
  // The whole conversation's cost is only on its runs, not on the rows of its messages.
  const latestQuery = useRun(latest.id);
  const latestRun = latestQuery.isPlaceholderData ? undefined : latestQuery.data;
  const agentName = useRunAgentName()(latest);
  const identity = useRunAgentIdentity()(latest);

  const words = useTranscriptWords("runs");
  const host = useNestedRunHost(latest.spaceId, undefined);

  return (
    <>
      <DetailBar
        icon={
          <PackageIcon
            type="agent"
            id={latest.packageId ?? ""}
            name={agentName}
            icon={identity.icon}
            color={identity.color}
          />
        }
        title={agentName}
        trail={[{ label: t("runs.title"), href: studio("runs") }]}
        current={t("run.conversation.title")}
        meta={
          <>
            <span>{t("runs.messages", { count: messages.length })}</span>
            {!latestQuery.error && (
              <>
                <span aria-hidden>·</span>
                {latestRun ? (
                  <SpendReadout spend={lineCost(latestRun)} />
                ) : (
                  <SkeletonLine className="w-14 text-xs leading-5" />
                )}
              </>
            )}
          </>
        }
      />
      <TranscriptTextContext value={words}>
        <NestedRunHostContext value={host}>
          <ConversationThread ref={threadRef}>
            {turns.map((turn) => (
              <ConversationMessage
                key={turn.message.id}
                turn={turn}
                following={messages.flatMap(({ id, previous_response_id }) =>
                  previous_response_id === turn.message.id ? id : [],
                )}
                onChoose={(to) => choose(turn.message.id, to)}
              />
            ))}
          </ConversationThread>
        </NestedRunHostContext>
      </TranscriptTextContext>
    </>
  );
}
