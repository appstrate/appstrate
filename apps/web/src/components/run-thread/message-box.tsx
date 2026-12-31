// SPDX-License-Identifier: Apache-2.0

import { useContext, useMemo, useState, type ReactNode } from "react";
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
import {
  ThreadConversationContext,
  useEndMessage,
  useIsWritten,
  useThreadDrafts,
} from "./thread-drafts";
import type { Thread } from "./use-thread";

/**
 * Where the reader goes on with an exchange by a message: after the last run of `thread`, at the
 * version that run executed, when the API says they may (`can_message`); what is written stays when it
 * says they may not, and there is no box otherwise. A question that waits for the reader takes the
 * message as its answer, without parameters; where its card alone answers it, that is said.
 */
export function MessageBox({ thread, agentName }: { thread: Thread; agentName: string }) {
  const { t } = useTranslation(["agents", "chat"]);
  const { can, ready } = usePermissions();
  const inChat = useContext(ThreadConversationContext) !== null;
  const writesInChat = useWritesInChat();
  const mayLaunch = can("agents:run") && (!inChat || writesInChat);
  const runPage = useRunPageLink();
  const launched = useStore(useThreadDrafts(), (held) => held.launched);
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const { last: row, known, end } = thread;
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
  const sender = useSendMessage({ ...last, after: last.id }, { onSent: useEndMessage() });
  const drawn = useIsWritten() || (mayLaunch && may);
  const [opening] = useState(drawn);

  if (!drawn) {
    if (!answers) return null;
    return (
      <div className={cn("pb-4", THREAD_COLUMN_CLASS)}>
        <p className="text-muted-foreground bg-card rounded-xl border px-3 py-3 text-center text-sm">
          {t("run.message.answerOnCard")}
        </p>
      </div>
    );
  }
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
  const blocked = (): ReactNode => {
    if (known && read?.answered) return answeredElsewhere(read);
    if (answers && !may) return t("run.message.answerOnCard");
    if (read ? !may : ready && !mayLaunch) return t("run.message.closed");
    if (thread.failure) return t("run.thread.exchangeError");
    if (read && !isTerminalRunStatus(read.status)) return t("run.message.wait");
    return !read || !known || !(isAtRest(last) || answers);
  };
  return (
    <div className={cn("pb-4", THREAD_COLUMN_CLASS)}>
      <MessageForm
        agentName={agentName}
        packageId={last.packageId}
        spaceId={last.spaceId}
        takes={takes}
        sender={sender}
        blocked={blocked()}
        note={last.version_ref === VERSION_DRAFT ? t("run.question.draft") : null}
        after={end === undefined ? undefined : { id: end, runNumber: row.runNumber }}
        placeholder={answers ? t("chat:composer.placeholderAnswer") : undefined}
        // Under a run just launched, it comes in place of the box that sent, whose focus went with it.
        autoFocus={inChat && (opening && launched === null ? true : "if-free")}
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
