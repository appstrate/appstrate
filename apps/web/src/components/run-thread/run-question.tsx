// SPDX-License-Identifier: Apache-2.0

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useStore } from "zustand";
import type { AskedQuestion } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { GivenAnswer, QuestionAnswers } from "@appstrate/ui/transcript/answer-lines";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import { QuestionFrame } from "@appstrate/ui/transcript/question-frame";
import { useAnswerOf } from "../../hooks/use-given-answer";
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
import { SkeletonLine } from "../skeleton-line";
import { useAnswerDraft } from "./thread-drafts";

/**
 * The question run `run` asks, in its agent's turn: the form for who answers it, or whom it waits for;
 * once it is settled, what was answered, and by whom.
 */
export function RunQuestion({
  run: { id: runId, answered: isAnswered },
  read: run,
  questions,
  next,
  versions,
}: {
  run: MessageRun;
  /** The run's detail, `undefined` until it is read. */
  read: EnrichedRun | undefined;
  /** As its call asks them, or as the run keeps them. */
  questions: readonly AskedQuestion[];
  /** The run its answer opens, when it is drawn under it. */
  next: MessageRun | undefined;
  /** The other answers it was given. */
  versions?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const answered = isAnswered || !!run?.answered;
  const pending = run && !answered ? pendingQuestion(run, viewerId) : null;

  // The control that held the focus goes away with the question.
  const card = useRef<HTMLElement>(null);
  const waits = pending !== null;
  const waited = useRef(waits);
  useEffect(() => {
    if (waited.current && !waits && document.activeElement === document.body) {
      card.current?.focus({ preventScroll: true });
    }
    waited.current = waits;
  }, [waits]);

  const count = questions.length || 1;
  return (
    <QuestionFrame
      ref={card}
      id={threadQuestionId(runId)}
      tabIndex={-1}
      title={t(waits ? "run.question.title" : "run.question.titleAsked", { count })}
      heading="h2"
      actions={versions}
      data-testid="run-question"
      className="my-2 outline-none"
    >
      {run && pending === "answer" ? (
        <AnswerForm run={run} questions={questions} />
      ) : run && pending ? (
        <WaitingQuestion run={run} questions={questions} pending={pending} />
      ) : run && answered ? (
        <GivenReply run={run} questions={questions} next={next} />
      ) : (
        <QuestionAnswers questions={questions} outcome={undefined} />
      )}
    </QuestionFrame>
  );
}

/** What was answered. */
function GivenReply({
  run,
  questions,
  next,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  next: MessageRun | undefined;
}) {
  const { outcome, by, loading } = useAnswerOf(run, next);
  if (!outcome && loading) return <SkeletonLine className="w-2/3" />;
  return (
    <>
      {outcome ? (
        <GivenAnswer questions={questions} outcome={outcome} />
      ) : (
        <QuestionAnswers questions={questions} outcome={undefined} />
      )}
      {by && <p className="text-muted-foreground text-xs">{by}</p>}
    </>
  );
}

function AnswerForm({ run, questions }: { run: EnrichedRun; questions: readonly AskedQuestion[] }) {
  const { t } = useTranslation(["agents", "chat"]);
  const [drafts, setDrafts] = useAnswerDraft(run.id);
  const answer = useAnswerRun(run);
  const inline = run.package_ephemeral;
  const agent = usePackageDetail("agent", inline ? undefined : (run.packageId ?? undefined));
  return (
    <>
      <QuestionForm
        questions={questions}
        drafts={drafts}
        onDrafts={setDrafts}
        pending={answer.isPending}
        onReply={(reply) => answer.launch(reply, run.spaceId)}
        note={
          <div className="text-muted-foreground flex flex-col gap-1 text-xs">
            <p>{t("chat:question.agentNote")}</p>
            {run.version_ref === VERSION_DRAFT && <p>{t("run.question.draft")}</p>}
          </div>
        }
        // An inline run has no agent to choose a connection for: the refusal is said, not asked about.
        error={inline && answer.refusal ? errorMessage(answer.error) : null}
        actions={<AbandonButton run={run} variant="ghost" disabled={answer.isPending} />}
      />
      {!inline && run.packageId && (
        <RunLaunchRecovery
          launcher={answer}
          packageId={run.packageId}
          integrationEntries={agent.data?.dependencies.integrations}
        />
      )}
    </>
  );
}

/** The question, and what its reader may do but answer it here. */
function WaitingQuestion({
  run,
  questions,
  pending,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  pending: PendingQuestion;
}) {
  const { t } = useTranslation("agents");
  const chat = useChatPath();
  const conversationId = run.message_session_id ?? run.origin_chat_session_id;
  const said = {
    answer: null,
    reply: t("run.question.inChat"),
    conversation: t("run.question.inConversation"),
    purged: t("run.question.purged"),
    nobody: t("run.question.nobody"),
    others: expectedSentence(run, t),
  }[pending];
  return (
    <>
      {questions.length > 0 && <QuestionAnswers questions={questions} outcome={undefined} />}
      <p className="text-muted-foreground">{said}</p>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {pending === "conversation" && conversationId && (
          <Button
            size="sm"
            className="max-sm:h-10"
            render={<Link to={chat(conversationId, "all")} />}
          >
            {t("run.openConversation")}
          </Button>
        )}
        {run.question?.can_abandon && <AbandonButton run={run} variant="outline" />}
      </div>
    </>
  );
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
  variant,
  disabled,
}: {
  run: EnrichedRun;
  variant: "ghost" | "outline";
  disabled?: boolean;
}) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState(false);
  const abandon = useCancelRun();
  return (
    <>
      <Button
        type="button"
        variant={variant}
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
