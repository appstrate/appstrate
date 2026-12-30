// SPDX-License-Identifier: Apache-2.0

import { useContext, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useStore } from "zustand";
import { cn } from "@appstrate/ui/cn";
import type { EnrichedRun } from "@appstrate/shared-types";
import { isTerminalRunStatus } from "@appstrate/ui/transcript/run-call";
import { THREAD_COLUMN_CLASS } from "@appstrate/ui/transcript/turn";
import { useListedAgent } from "../../hooks/use-agent-crumb";
import { useSendMessage } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { usePermissions, useWritesInChat } from "../../hooks/use-permissions";
import { useRunPageLink } from "../../hooks/use-run-page-href";
import { useRun } from "../../hooks/use-runs";
import { launchInput, messageParameters, type MessageTakes } from "../../lib/agent-input";
import { isAtRest, isTalkedTo } from "../../lib/exchange-message";
import { answeredUnseen } from "../../lib/run-answer";
import { pendingQuestion } from "../../lib/pending-question";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { authStore } from "../../stores/auth-store";
import { RetryAlert } from "../retry-alert";
import { SpaceReadersNote } from "../space-readers";
import { MessageForm } from "./message-form";
import { ThreadConversationContext, useMessageDraft, useThreadDrafts } from "./thread-drafts";
import { useOpeningFocus } from "./use-opening-focus";
import type { Thread } from "./use-thread";

/**
 * Where the reader goes on with an exchange by a message: after the last run of `thread`, at the
 * version that run executed, when the API says they may (`can_message`). It stays, out of use, while
 * that run goes or is read. A question that waits for the reader takes the message as its answer,
 * without parameters; where its card alone answers it, that is said in the box's place. A message
 * that `moved` leaves by the button alone, which names the run it goes after. It takes what the agent
 * declares at that version: nothing leaves before that is read.
 */
export function MessageBox({ thread, agentName }: { thread: Thread; agentName: string }) {
  const { t } = useTranslation(["agents", "chat"]);
  const { can } = usePermissions();
  const inChat = useContext(ThreadConversationContext) !== null;
  const writesInChat = useWritesInChat();
  const mayLaunch = can("agents:run") && (!inChat || writesInChat);
  const runPage = useRunPageLink();
  const launched = useStore(useThreadDrafts(), (held) => held.launched);
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const { last: row, known } = thread;
  const query = useRun(mayLaunch ? row.id : undefined);
  // A list's row may stand in for the run, without what is asked here.
  const read = query.isPlaceholderData ? undefined : query.data;
  const last = read ?? row;
  const listed = useListedAgent(row.packageId ?? undefined);
  // Until the last run is read, the one read before it holds the box's place, else a guess off its row.
  const [held, setHeld] = useState(
    () =>
      isTalkedTo(row, listed) &&
      row.userId === viewerId &&
      !row.root_run_id &&
      !row.origin_chat_session_id &&
      !row.message_session_id,
  );
  const may = read?.can_message ?? held;
  if (may !== held) setHeld(may);

  const agent = usePackageDetail("agent", last.packageId ?? undefined, {
    version: last.version_ref,
    enabled: !!read?.can_message,
  });
  const input = agent.data && launchInput(agent.data.input);
  const declared = agent.data?.message ?? null;
  const answers = !!read && pendingQuestion(read, viewerId) === "answer";
  const takes = useMemo<MessageTakes | undefined>(
    () => input && { message: declared, parameters: answers ? null : messageParameters(input) },
    [input, declared, answers],
  );
  const area = useOpeningFocus();
  const { clear } = useMessageDraft();
  const sender = useSendMessage({ ...last, after: last.id }, { onSent: clear });

  if (answers && !may) {
    return (
      <div className={cn("pb-4", THREAD_COLUMN_CLASS)}>
        <p className="text-muted-foreground bg-card rounded-xl border px-3 py-3 text-center text-sm">
          {t("run.message.answerOnCard")}
        </p>
      </div>
    );
  }
  if (!mayLaunch || !may) return null;
  /** Where the question of `run` has its answer; the run this page launched for it is about to be drawn. */
  const answeredElsewhere = (run: EnrichedRun) => {
    if (!run.answered_by_run_id) return answeredUnseen(run, t);
    const by = thread.runs.find(({ id }) => id === run.answered_by_run_id);
    const href = by && by.id !== launched && runPage(by);
    if (!href) return t("run.message.wait");
    return (
      <Link to={href} className="underline underline-offset-2">
        {t("run.answer.inRun", { number: by.runNumber })}
      </Link>
    );
  };
  const waits = thread.failure
    ? t("run.thread.exchangeError")
    : read && !isTerminalRunStatus(read.status)
      ? t("run.message.wait")
      : known && read?.answered
        ? answeredElsewhere(read)
        : null;
  return (
    <div className={cn("pb-4", THREAD_COLUMN_CLASS)}>
      <MessageForm
        ref={area}
        agentName={agentName}
        packageId={last.packageId}
        takes={takes}
        sender={sender}
        ready={!!read?.can_message && known && (isAtRest(last) || answers)}
        waits={waits}
        hint={last.version_ref === VERSION_DRAFT ? t("run.question.draft") : null}
        // The run it launches may be drawn before its launch is answered.
        after={thread.moved && !sender.isPending ? row.runNumber : null}
        placeholder={answers ? t("chat:composer.placeholderAnswer") : undefined}
      />
      {/* Not `error`, which is empty while a run's event has the agent read again. */}
      {!input && agent.errorUpdateCount > 0 && (
        <RetryAlert
          className="mt-2"
          message={t("run.message.fieldsUnread")}
          onRetry={() => void agent.refetch()}
        />
      )}
      <SpaceReadersNote spaceId={last.spaceId} />
    </div>
  );
}
