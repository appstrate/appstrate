// SPDX-License-Identifier: Apache-2.0

/**
 * The question a run ended on, after its exchange or above its own page: the form for who answers
 * it; the questions, and whom they wait for, for anyone else; on its own page, the answer it got.
 */

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { MessageCircleQuestionIcon, X } from "lucide-react";
import { useStore } from "zustand";
import type { AskedQuestion, QuestionAnswer } from "@appstrate/core/question";
import type { EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { GivenAnswer, QuestionAnswers } from "@appstrate/ui/transcript/answer-lines";
import { answersOf } from "@appstrate/ui/transcript/question-drafts";
import { QuestionForm } from "@appstrate/ui/transcript/question-form";
import { TranscriptTextContext } from "@appstrate/ui/transcript/transcript-text";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useAnswerOf } from "../../hooks/use-given-answer";
import { useAbandonRun, useAnswerRun, type SettleState } from "../../hooks/use-mutations";
import { usePackageDetail } from "../../hooks/use-packages";
import { useReplyToRun } from "../../hooks/use-reply-to-run";
import { useRun } from "../../hooks/use-runs";
import { useConversationPageLink } from "../../hooks/use-run-page-href";
import { useTranscriptWords } from "../../hooks/use-run-transcript";
import { useChatPath } from "../../hooks/use-scope";
import { errorMessage } from "../../lib/mutation-error";
import { pendingQuestion, type PendingQuestion } from "../../lib/pending-question";
import { VERSION_DRAFT } from "../../lib/version-selector";
import { authStore } from "../../stores/auth-store";
import { ConfirmModal } from "../confirm-modal";
import { RunLaunchRecovery } from "../run-launch-recovery";
import { SkeletonLine } from "../skeleton-line";

interface Unsent {
  questions: readonly AskedQuestion[];
  answers: readonly QuestionAnswer[];
}

const NO_DRAFTS: readonly QuestionAnswer[] = [];

/** What `drafts` answer to the questions of `run`; `null` when nothing is written. */
function unsentOf(run: EnrichedRun, drafts = NO_DRAFTS): Unsent | null {
  const questions = run.question?.asked?.questions;
  const answers = questions && answersOf(questions, drafts);
  return answers ? { questions, answers } : null;
}

/** `run`: the run's detail, `undefined` until it is read; what is being written outlives a new one. */
export function AgentQuestion({
  run,
  className,
}: {
  run: EnrichedRun | undefined;
  className?: string;
}) {
  const words = useTranscriptWords();
  const viewerId = useStore(authStore, (s) => s.user?.id);
  const pending = run ? pendingQuestion(run, viewerId) : null;
  const asked = run?.question?.asked?.questions;

  // What is written for each run's question: another version of the message hides its form, which
  // comes back as it was.
  const [drafts, setDrafts] = useState<Record<string, readonly QuestionAnswer[]>>({});
  // Whether what settles it from here is on its way, or taken.
  const [sent, setSent] = useState<Record<string, boolean>>({});
  // The run last written for. Settled elsewhere, its form goes for good: what was written in it is
  // said, and shown, not to have left.
  const [writtenFor, setWrittenFor] = useState<string>();
  const { data: written, isPlaceholderData } = useRun(writtenFor);
  const unsent =
    written && !isPlaceholderData && !written.question?.awaiting && !sent[written.id]
      ? unsentOf(written, drafts[written.id])
      : null;
  const settle = (runId: string) => (state: SettleState) =>
    setSent((held) => ({ ...held, [runId]: state !== "refused" }));

  // The control that held the focus goes away with the question.
  const place = useRef<HTMLDivElement>(null);
  const waits = pending !== null;
  const waited = useRef(waits);
  useEffect(() => {
    if (waited.current && !waits && document.activeElement === document.body) {
      place.current?.focus({ preventScroll: true });
    }
    waited.current = waits;
  }, [waits]);

  return (
    <TranscriptTextContext value={words}>
      <div ref={place} tabIndex={-1} className={cn("flex flex-col gap-4 outline-none", className)}>
        {unsent && <UnsentNotice {...unsent} onClose={() => setWrittenFor(undefined)} />}
        {run && pending && (
          <QuestionCard run={run} count={asked?.length ?? 1}>
            {pending === "answer" && asked ? (
              <AnswerForm
                key={run.id}
                run={run}
                questions={asked}
                drafts={drafts[run.id] ?? NO_DRAFTS}
                onDrafts={(answers) => {
                  setDrafts((held) => ({ ...held, [run.id]: answers }));
                  setWrittenFor(run.id);
                }}
                onSettle={settle(run.id)}
              />
            ) : (
              <WaitingQuestion run={run} pending={pending} onSettle={settle(run.id)} />
            )}
          </QuestionCard>
        )}
      </div>
    </TranscriptTextContext>
  );
}

function QuestionCard({
  run,
  count,
  className,
  children,
}: {
  run: Pick<EnrichedRun, "question">;
  count: number;
  className?: string | undefined;
  children: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      data-testid="agent-question"
      className={cn(
        "border-border bg-card flex min-w-0 flex-col gap-4 rounded-lg border p-4 text-sm",
        className,
      )}
    >
      <h2 id={titleId} className="flex items-start gap-2 font-medium">
        <MessageCircleQuestionIcon
          aria-hidden
          className="text-muted-foreground mt-0.5 size-4 shrink-0"
        />
        {t(run.question?.answered ? "run.question.titleAsked" : "run.question.title", { count })}
      </h2>
      {children}
    </section>
  );
}

function AnswerForm({
  run,
  questions,
  drafts,
  onDrafts,
  onSettle,
}: {
  run: EnrichedRun;
  questions: readonly AskedQuestion[];
  drafts: readonly QuestionAnswer[];
  onDrafts: (drafts: readonly QuestionAnswer[]) => void;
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
        onReply={(reply) => answer.launch(reply, run.spaceId)}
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
  pending,
  onSettle,
}: {
  run: EnrichedRun;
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
      {run.question?.asked && (
        <QuestionAnswers questions={run.question.asked.questions} outcome={undefined} />
      )}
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

/** What was answered, on the page of the run that asked, and the way to what came of it. */
export function AnsweredQuestion({ run, className }: { run: EnrichedRun; className?: string }) {
  const { t } = useTranslation("agents");
  const words = useTranscriptWords();
  const { answering, outcome, by, loading } = useAnswerOf(run);
  const to = useConversationPageLink();
  const questions = run.question?.asked?.questions;
  if (!run.question?.answered || !questions) return null;
  const href = answering && to(answering);
  return (
    <TranscriptTextContext value={words}>
      <QuestionCard run={run} count={questions.length} className={className}>
        {loading ? (
          <SkeletonLine className="w-2/3" />
        ) : outcome ? (
          <GivenAnswer questions={questions} outcome={outcome} />
        ) : (
          <QuestionAnswers questions={questions} outcome={undefined} />
        )}
        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs empty:hidden">
          {by && <span>{by}</span>}
          {href && (
            <Link to={href} className="hover:text-foreground underline">
              {t("run.question.next")}
            </Link>
          )}
        </div>
      </QuestionCard>
    </TranscriptTextContext>
  );
}

function UnsentNotice({ questions, answers, onClose }: Unsent & { onClose: () => void }) {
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
