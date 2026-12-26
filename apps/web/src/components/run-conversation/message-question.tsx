// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { QuestionOutcome } from "@appstrate/core/question";
import { extractFileIds } from "@appstrate/core/file-uri";
import { FileChip } from "@appstrate/ui/components/file-chip";
import { GivenAnswer } from "@appstrate/ui/transcript/answer-lines";
import { UserBubble, UserTurnFiles } from "@appstrate/ui/transcript/turn";
import { UserTurnSkeleton } from "@appstrate/ui/transcript/turn-skeleton";
import type { useFiles } from "../../hooks/use-files";
import { useGivenAnswerFacts } from "../../hooks/use-given-answer";
import { usePermissions } from "../../hooks/use-permissions";
import { useRoleRefusal } from "../../hooks/use-role-refusal";
import { humanizeInputKey } from "../../lib/agent-input";
import { roleRefusalText, RUN_INPUT_READ } from "../../lib/role-refusal";
import { runQuestion, type AskedInput, type RunQuestion } from "../../lib/run-question";
import { MessageFiles } from "./message-files";

/** What the person's side of a message shows, `run` being its detail (`runQuestion`). */
export function MessageQuestion({
  run,
  answer,
  answerUnread,
  files,
  saysRefusal,
}: {
  run: EnrichedRun;
  /** The answer it opens on, off its transcript. */
  answer: QuestionOutcome | undefined;
  /** Its transcript, which may open on one, is still being read. */
  answerUnread: boolean;
  files: ReturnType<typeof useFiles>;
  /** Whether a question the reader's role does not show is said to be; else nothing stands for it. */
  saysRefusal: boolean;
}) {
  const { t } = useTranslation("agents");
  const question = runQuestion(run, usePermissions().can("agents:read"));
  const given = useGivenAnswerFacts(run, !!answer);
  const withheld = question.kind === "withheld" && saysRefusal && !answer;
  const refusal = useRoleRefusal(run.spaceId, RUN_INPUT_READ, withheld);
  const { inlineFileNames } = question;

  // An answer is all its run was given, unless a message stood for it.
  const alone = !!answer && !("in_message" in answer);
  const asked = alone ? null : askedOf(question, t);
  // Nothing recorded, or an inline run's own prompt: what an answer leaves of its run's input.
  if (answerUnread && !["text", "values", "none"].includes(question.kind)) {
    return <UserTurnSkeleton width="w-2/5" />;
  }

  return (
    <>
      {(run.file_counts.input > 0 || inlineFileNames.length > 0) && (
        <UserTurnFiles>
          <MessageFiles
            runId={run.id}
            direction="input"
            count={run.file_counts.input}
            order={extractFileIds(run.input)}
            query={files}
          />
          {inlineFileNames.map((name, index) => (
            <FileChip key={index} name={name} title={name} />
          ))}
        </UserTurnFiles>
      )}
      {(answer || asked) && (
        <UserBubble>
          {answer ? (
            <div className="flex flex-col gap-3">
              <GivenAnswer questions={given.questions} outcome={answer} />
              {asked}
            </div>
          ) : (
            asked
          )}
        </UserBubble>
      )}
      {answer && given.note && <Note>{given.note}</Note>}
      {withheld && <Note>{roleRefusalText(t, "agents:run.snapshotInputNoAccess", refusal)}</Note>}
      {question.history && <Note>{t("run.conversation.history")}</Note>}
    </>
  );
}

function askedOf(question: RunQuestion, t: TFunction): ReactNode {
  switch (question.kind) {
    case "text":
    case "values":
      return <Asked input={question} />;
    case "inline":
      return (
        <div className="flex flex-col gap-3">
          <div>{question.prompt}</div>
          {question.input && <Asked input={question.input} />}
        </div>
      );
    case "expired":
    case "missing":
      return (
        <span className="text-muted-foreground">
          {question.kind === "expired"
            ? t("agents:run.conversation.expired")
            : t("agents:run.conversation.missing")}
        </span>
      );
    default:
      return null;
  }
}

function Asked({ input }: { input: AskedInput }) {
  if (input.kind === "text") return <div>{input.text}</div>;
  return (
    <dl className="flex flex-col gap-2">
      {input.values.map(({ name, text }) => (
        <div key={name}>
          <dt className="text-muted-foreground text-xs">{humanizeInputKey(name)}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 max-w-[80%] text-right text-xs">{children}</p>;
}
