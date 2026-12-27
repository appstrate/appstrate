// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useStore } from "zustand";
import type { AskedQuestion } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { draftsOf } from "@appstrate/ui/transcript/question-drafts";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import { QuestionFrame } from "@appstrate/ui/transcript/question-frame";
import { useAnswerRun, useCancelRun } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import type { MessageRun } from "../../hooks/use-run-conversation";
import { useChatPath } from "../../hooks/use-scope";
import { errorMessage } from "../../lib/mutation-error";
import { pendingQuestion, type PendingQuestion } from "../../lib/pending-question";
import { threadQuestionId } from "../../lib/thread-scroll";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { authStore } from "../../stores/auth-store";
import { ConfirmModal } from "../confirm-modal";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { useAnswerDraft } from "./thread-drafts";

/**
 * The question run `run` asks, in its agent's turn: the form its reader answers it with, or whom it
 * waits for. Settled, the form stays as it was, out of use and filled with the answer, for the thread
 * not to move; the next run was given that answer, and draws it on the person's side.
 */
export function RunQuestion({
  run: row,
  read: run,
  questions,
}: {
  run: MessageRun;
  /** The run's detail, `undefined` until it is read. */
  read: EnrichedRun | undefined;
  /** As its call asks them, or as the run keeps them. */
  questions: readonly AskedQuestion[];
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const pending = run && !row.answered ? pendingQuestion(run, viewerId) : null;
  const waits = pending !== null;
  const settled = !!run && (run.answered || run.status !== "input_required");
  const [drafts, setDrafts] = useAnswerDraft(row.id);
  const answer = useAnswerRun(row);
  const inline = row.package_ephemeral;
  const agentId = pending === "answer" && !inline ? row.packageId : null;
  const agent = usePackageDetail("agent", agentId ?? undefined);
  const chat = useChatPath();
  const conversationId = run && (run.message_session_id ?? run.origin_chat_session_id);

  // The control that held the focus is out of use once the question is settled.
  const card = useRef<HTMLElement>(null);
  const waited = useRef(waits);
  useEffect(() => {
    const focused = document.activeElement;
    const held = focused === document.body || card.current?.contains(focused);
    if (waited.current && !waits && held) card.current?.focus({ preventScroll: true });
    waited.current = waits;
  }, [waits]);

  const said = run && saidOf(run, pending, t);
  return (
    <QuestionFrame
      ref={card}
      id={threadQuestionId(row.id)}
      tabIndex={-1}
      title={t("run.question.title", { count: questions.length || 1 })}
      heading="h2"
      data-testid="run-question"
      className="my-2 outline-none"
    >
      <QuestionForm
        questions={questions}
        drafts={settled ? draftsOf(run.question?.answer) : drafts}
        onDrafts={setDrafts}
        disabled={pending !== "answer"}
        pending={answer.isPending}
        onReply={(reply) => answer.launch(reply, row.spaceId)}
        note={
          <div className="text-muted-foreground flex flex-col gap-1">
            <p className="text-xs">{t("chat:question.agentNote")}</p>
            {run?.version_ref === VERSION_DRAFT && (
              <p className="text-xs">{t("run.question.draft")}</p>
            )}
            {said && <p>{said}</p>}
          </div>
        }
        // An inline run has no agent to choose a connection for: the refusal is said, not asked about.
        error={inline && answer.refusal ? errorMessage(answer.error) : null}
        actions={
          <>
            <AbandonButton
              run={row}
              disabled={!waits || !run?.question?.can_abandon || answer.isPending}
            />
            {pending === "conversation" && conversationId && (
              <Button
                size="sm"
                className="max-sm:h-10"
                render={<Link to={chat(conversationId, "all")} />}
              >
                {t("run.openConversation")}
              </Button>
            )}
          </>
        }
      />
      {agentId && (
        <RunLaunchRecovery
          launcher={answer}
          packageId={agentId}
          integrationEntries={agent.data?.dependencies.integrations}
        />
      )}
    </QuestionFrame>
  );
}

/** Whom the question of `run` waits for, or who answered it, when the form does not tell. */
function saidOf(run: EnrichedRun, pending: PendingQuestion | null, t: TFunction): string | null {
  switch (pending) {
    case "answer":
      return null;
    case "reply":
      return t("run.question.inChat");
    case "conversation":
      return t("run.question.inConversation");
    case "purged":
      return t("run.question.purged");
    case "nobody":
      return t("run.question.nobody");
    case "others":
      return expectedSentence(run, t);
    case null:
      // By a run its reader is not told of, nothing else on the page would say it.
      if (!run.answered || run.answered_by_run_id) return null;
      // Only the chat answers the assistant.
      return t(run.of_assistant ? "run.answer.inChat" : "run.answer.unreadable");
  }
}

/** Whom `run` waits for, told to someone else. */
function expectedSentence(run: EnrichedRun, t: TFunction): string {
  const name = run.end_user_name ?? run.user_name;
  switch (run.question?.awaiting) {
    case "run": {
      const agent = run.origin_run?.agent_name;
      return agent ? t("run.question.awaitsAgent", { name: agent }) : t("run.question.awaitsRun");
    }
    case "chat":
      return t("run.question.awaitsChat");
    default:
      return name ? t("run.question.awaits", { name }) : t("run.question.awaitsPerson");
  }
}

function AbandonButton({
  run,
  disabled,
}: {
  run: Pick<EnrichedRun, "id" | "spaceId">;
  disabled: boolean;
}) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState(false);
  const abandon = useCancelRun();
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-sm:h-10"
        disabled={disabled}
        onClick={() => setAsking(true)}
      >
        {t("run.question.abandon")}
      </Button>
      <ConfirmModal
        open={asking}
        onClose={() => setAsking(false)}
        onConfirm={() =>
          abandon.mutate(
            { id: run.id, spaceId: run.spaceId },
            { onSuccess: () => setAsking(false) },
          )
        }
        isPending={abandon.isPending}
        title={t("run.question.abandonTitle")}
        description={t("run.question.abandonDescription")}
        confirmLabel={t("run.question.abandon")}
      />
    </>
  );
}
