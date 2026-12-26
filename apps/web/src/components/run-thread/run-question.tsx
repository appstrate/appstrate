// SPDX-License-Identifier: Apache-2.0

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { X } from "lucide-react";
import { useStore } from "zustand";
import type { AskedQuestion, QuestionAnswer, QuestionReply } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { GivenAnswer, QuestionAnswers } from "@appstrate/ui/transcript/answer-lines";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import { QuestionFrame } from "@appstrate/ui/transcript/question-frame";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useAnswerOf } from "../../hooks/use-given-answer";
import { useAbandonRun, useAnswerRun, type SettleState } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { useReplyToRun } from "../../hooks/use-reply-to-run";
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

const NO_DRAFTS: readonly QuestionAnswer[] = [];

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
  takesFocus,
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
  /** The reader came to answer it. */
  takesFocus: boolean;
}) {
  const { t } = useTranslation("agents");
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const [{ drafts = NO_DRAFTS, sent }, write] = useAnswerDraft(runId);
  const settle = (state: SettleState) =>
    write((draft) => ({
      ...draft,
      sent: state === "refused" ? undefined : { ...draft.sent, taken: state === "taken" },
    }));

  const answered = isAnswered || !!(sent?.taken && sent.reply);
  const pending = run && !answered ? pendingQuestion(run, viewerId) : null;
  // Settled elsewhere, its form goes for good: what was written in it is said not to have left.
  const unsent = run && !run.question?.awaiting && !sent ? answersOf(questions, drafts) : null;

  // The control that held the focus goes away with the question.
  const card = useRef<HTMLElement>(null);
  const waits = pending !== null;
  const waited = useRef(waits);
  const takeFocus = useEffectEvent(() => {
    if (takesFocus) card.current?.focus({ preventScroll: true });
  });
  useEffect(() => takeFocus(), []);
  useEffect(() => {
    if (waited.current && !waits && document.activeElement === document.body) {
      card.current?.focus({ preventScroll: true });
    }
    waited.current = waits;
  }, [waits]);

  const count = questions.length || 1;
  return (
    <div className="my-2 flex flex-col gap-4">
      {unsent && (
        <UnsentNotice questions={questions} answers={unsent} onClose={() => write(() => ({}))} />
      )}
      <QuestionFrame
        ref={card}
        id={threadQuestionId(runId)}
        tabIndex={-1}
        title={t(waits ? "run.question.title" : "run.question.titleAsked", { count })}
        heading="h2"
        actions={versions}
        data-testid="run-question"
        className="outline-none"
      >
        {run && pending === "answer" ? (
          <AnswerForm
            run={run}
            questions={questions}
            drafts={drafts}
            onDrafts={(next) => write((draft) => ({ ...draft, drafts: next }))}
            onReply={(reply) => write((draft) => ({ ...draft, sent: { reply, taken: false } }))}
            onSettle={settle}
          />
        ) : run && pending ? (
          <WaitingQuestion run={run} questions={questions} pending={pending} onSettle={settle} />
        ) : run && answered ? (
          <GivenReply run={run} questions={questions} next={next} sent={sent?.reply} />
        ) : (
          <QuestionAnswers questions={questions} outcome={undefined} />
        )}
      </QuestionFrame>
    </div>
  );
}

/** What was answered: `sent` from here, until the run that opens on it is read. */
function GivenReply({
  run,
  questions,
  next,
  sent,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  next: MessageRun | undefined;
  sent: QuestionReply | undefined;
}) {
  const { outcome, by, loading } = useAnswerOf(run, next, sent);
  if (!outcome) {
    return loading ? (
      <SkeletonLine className="w-2/3" />
    ) : (
      <QuestionAnswers questions={questions} outcome={undefined} />
    );
  }
  return (
    <>
      <GivenAnswer questions={questions} outcome={outcome} />
      {by && <p className="text-muted-foreground text-xs">{by}</p>}
    </>
  );
}

function AnswerForm({
  run,
  questions,
  drafts,
  onDrafts,
  onReply,
  onSettle,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  drafts: readonly QuestionAnswer[];
  onDrafts: (drafts: readonly QuestionAnswer[]) => void;
  onReply: (reply: QuestionReply) => void;
  onSettle: (state: SettleState) => void;
}) {
  const { t } = useTranslation(["agents", "chat"]);
  const answer = useAnswerRun(run, { onSettle });
  const inline = run.package_ephemeral;
  const agent = usePackageDetail("agent", inline ? undefined : (run.packageId ?? undefined));
  // An inline run has no agent to choose a connection for: the refusal is said, not asked about.
  const asks = !inline && answer.refusal !== null;
  return (
    <>
      <QuestionForm
        questions={questions}
        drafts={drafts}
        onDrafts={onDrafts}
        pending={answer.isPending}
        onReply={(reply) => {
          onReply(reply);
          answer.launch(reply, run.spaceId);
        }}
        note={
          <div className="text-muted-foreground flex flex-col gap-1 text-xs">
            <p>{t("chat:question.agentNote")}</p>
            {run.version_ref === VERSION_DRAFT && <p>{t("run.question.draft")}</p>}
          </div>
        }
        error={answer.error && !answer.isPending && !asks ? errorMessage(answer.error) : null}
        actions={
          <AbandonButton
            run={run}
            variant="ghost"
            disabled={answer.isPending}
            onSettle={onSettle}
          />
        }
      />
      {asks && run.packageId && (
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
  onSettle,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  pending: PendingQuestion;
  onSettle: (state: SettleState) => void;
}) {
  const { t } = useTranslation("agents");
  const reply = useReplyToRun();
  const chat = useChatPath();
  const conversationId = run.message_session_id ?? run.origin_chat_session_id;
  const said = {
    answer: null,
    reply: t("run.question.inChat"),
    conversation: t("run.question.inConversation"),
    purged: t("run.question.purged"),
    nobody: t("run.question.nobody"),
    unable: t("run.question.unable"),
    others: expectedSentence(run, t),
  }[pending];
  return (
    <>
      {questions.length > 0 && <QuestionAnswers questions={questions} outcome={undefined} />}
      <p className="text-muted-foreground">{said}</p>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {pending === "reply" && (
          <PendingButton
            size="sm"
            className="max-sm:h-10"
            pending={reply.isPending}
            onClick={() => reply.mutate(run.id)}
          >
            {t("run.reply")}
          </PendingButton>
        )}
        {pending === "conversation" && conversationId && (
          <Button
            size="sm"
            className="max-sm:h-10"
            render={<Link to={chat(conversationId, "all")} />}
          >
            {t("run.question.openConversation")}
          </Button>
        )}
        {run.question?.can_abandon && (
          <AbandonButton run={run} variant="outline" onSettle={onSettle} />
        )}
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
  onSettle,
}: {
  run: EnrichedRun;
  variant: "ghost" | "outline";
  disabled?: boolean;
  onSettle: (state: SettleState) => void;
}) {
  const { t } = useTranslation("agents");
  const [asking, setAsking] = useState(false);
  const abandon = useAbandonRun({ onSettle });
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
        onConfirm={() => abandon.mutate(run, { onSuccess: () => setAsking(false) })}
        isPending={abandon.isPending}
        title={t("run.question.abandonTitle")}
        description={t("run.question.abandonDescription")}
        confirmLabel={t("run.question.abandon")}
      />
    </>
  );
}

function UnsentNotice({
  questions,
  answers,
  onClose,
}: {
  questions: readonly AskedQuestion[];
  answers: readonly QuestionAnswer[];
  onClose: () => void;
}) {
  const { t } = useTranslation(["agents", "common"]);
  return (
    <Alert
      variant="warning"
      action={
        <Button variant="ghost" size="icon-sm" aria-label={t("common:btn.close")} onClick={onClose}>
          <X />
        </Button>
      }
    >
      <AlertTitle>{t("run.question.unsent")}</AlertTitle>
      <AlertDescription>
        <QuestionAnswers questions={questions} outcome={{ answers: [...answers] }} />
      </AlertDescription>
    </Alert>
  );
}
